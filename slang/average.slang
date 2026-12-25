// Finished frames of one scene averaged onto their reference: each is resampled where the field puts
// it, then counted at each pixel by how far its light agrees with the reference's and how much of the
// reference's detail it kept. Light is a fraction of full scale throughout.

import px;
import light;
import catmull_rom;
import clipped;
import field;
import lanes;
import packed;
import prelude;

struct Params {
    uint width;
    uint height;
    uint frame_width;
    uint frame_height;
    int reference_left;
    int reference_top;
    int frame_left;
    int frame_top;
    int grid_left;
    int grid_top;
    uint grid_width;
    uint grid_height;
    uint tile;
    float gain;
    /// The variance of a `WINDOW` mean's difference between 2 frames at a light: `alpha * light + sigma_sq`.
    float alpha;
    float sigma_sq;
    int output_left;
    int output_top;
    uint output_width;
    uint output_height;
};

[vk::binding(0, 0)] ConstantBuffer<Params> params;
[vk::binding(1, 0)] StructuredBuffer<uint> reference;
[vk::binding(2, 0)] StructuredBuffer<uint> frame;
[vk::binding(3, 0)] StructuredBuffer<float> placement;
[vk::binding(4, 0)] RWStructuredBuffer<float> luma;
// The frame on the reference's pixels in the reference's light, `CLIPPED` where it did not reach.
[vk::binding(5, 0)] RWStructuredBuffer<float> warped;
[vk::binding(6, 0)] RWStructuredBuffer<float> trust;
// Four floats an output pixel: the weighed light of every frame but the reference, and its weight.
[vk::binding(7, 0)] RWStructuredBuffer<float> sums;
[vk::binding(8, 0)] RWStructuredBuffer<uint> averaged;
[vk::binding(9, 0)] RWStructuredBuffer<Atomic<uint> > differences;

// Pixels either side whose light and detail are compared.
static const int WINDOW = 2;
static const int WINDOW_SIDE = 2 * WINDOW + 1;
static const float WINDOW_PIXELS = float(WINDOW_SIDE * WINDOW_SIDE);
// `merge.slang`'s, in the same units.
static const float MOVED_FROM = 2.5;
static const float MOVED_AT = 5.0;
static const float ALIASING = 0.25;
// The share of the reference's detail a frame keeps while still counting in full.
static const float SHARP_ENOUGH = 0.67;
// What white grain adds to `average_trust`'s sum of squared steps, over the variance `alpha` and
// `sigma_sq` state: a pixel's own is `WINDOW_PIXELS / 2` of that, and each step holds 2 pixels'.
static const float GRAIN_DETAIL = float(WINDOW_SIDE * (2 * WINDOW_SIDE - 1)) * WINDOW_PIXELS;

float3 light_at(StructuredBuffer<uint> words, uint base)
{
    return float3(
        level_of(half_of(words[base / 2], base)),
        level_of(half_of(words[(base + 1) / 2], base + 1)),
        level_of(half_of(words[(base + 2) / 2], base + 2))) / FULL_SCALE;
}

float3 reference_at(int x, int y)
{
    let cx = uint(clamp(x, 0, int(params.width) - 1));
    let cy = uint(clamp(y, 0, int(params.height) - 1));
    return light_at(reference, wide_at<Drawn>(cx, cy, measured<Drawn>(params.width)) * 3);
}

float3 frame_at(int x, int y)
{
    let cx = uint(clamp(x, 0, int(params.frame_width) - 1));
    let cy = uint(clamp(y, 0, int(params.frame_height) - 1));
    return light_at(frame, wide_at<Drawn>(cx, cy, measured<Drawn>(params.frame_width)) * 3);
}

float3 warped_at(int x, int y)
{
    let cx = uint(clamp(x, 0, int(params.width) - 1));
    let cy = uint(clamp(y, 0, int(params.height) - 1));
    let at = wide_at<Drawn>(cx, cy, measured<Drawn>(params.width)) * 3;
    return float3(warped[at], warped[at + 1], warped[at + 2]);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void average_luma(uint3 gid : SV_DispatchThreadID)
{
    if (gid.x >= params.frame_width || gid.y >= params.frame_height) { return; }
    luma[wide_at<Drawn>(gid.x, gid.y, measured<Drawn>(params.frame_width)).n] =
        dot(LUMA, frame_at(int(gid.x), int(gid.y)));
}

[shader("compute")]
[numthreads(8, 8, 1)]
void average_warp(uint3 gid : SV_DispatchThreadID)
{
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    FieldGrid grid;
    grid.left = params.grid_left;
    grid.top = params.grid_top;
    grid.width = params.grid_width;
    grid.height = params.grid_height;
    grid.tile = params.tile;
    let x = float(params.reference_left) + float(gid.x);
    let y = float(params.reference_top) + float(gid.y);
    let moved = displaced(placement, grid, x, y);
    let qx = x + moved.x - float(params.frame_left);
    let qy = y + moved.y - float(params.frame_top);
    let at = wide_at<Drawn>(gid.x, gid.y, measured<Drawn>(params.width)) * 3;
    if (qx < 0.0 || qy < 0.0 || qx > float(params.frame_width - 1) || qy > float(params.frame_height - 1)) {
        warped[at] = CLIPPED;
        warped[at + 1] = CLIPPED;
        warped[at + 2] = CLIPPED;
        return;
    }
    let ix = int(floor(qx));
    let iy = int(floor(qy));
    let across = cubic_weights(qx - float(ix));
    let down = cubic_weights(qy - float(iy));
    float3 sum = float3(0.0);
    for (int j = 0; j < 4; j++) {
        for (int i = 0; i < 4; i++) {
            sum += across[i] * down[j] * frame_at(ix + i - 1, iy + j - 1);
        }
    }
    warped[at] = params.gain * sum.x;
    warped[at + 1] = params.gain * sum.y;
    warped[at + 2] = params.gain * sum.z;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void average_trust(uint3 gid : SV_DispatchThreadID)
{
    if (gid.x >= params.width || gid.y >= params.height) { return; }
    let here = wide_at<Drawn>(gid.x, gid.y, measured<Drawn>(params.width)).n;
    float3 ours = float3(0.0);
    float3 ours_squared = float3(0.0);
    float3 theirs = float3(0.0);
    float our_detail = 0.0;
    float their_detail = 0.0;
    for (int j = -WINDOW; j <= WINDOW; j++) {
        float our_left = 0.0;
        float their_left = 0.0;
        for (int i = -WINDOW; i <= WINDOW; i++) {
            let x = int(gid.x) + i;
            let y = int(gid.y) + j;
            let r = reference_at(x, y);
            let f = warped_at(x, y);
            if (!usable(f.x)) {
                trust[here] = 0.0;
                return;
            }
            ours += r;
            ours_squared += r * r;
            theirs += f;
            let our_luma = dot(LUMA, r);
            let their_luma = dot(LUMA, f);
            if (i > -WINDOW) {
                our_detail += (our_luma - our_left) * (our_luma - our_left);
                their_detail += (their_luma - their_left) * (their_luma - their_left);
            }
            let our_below = our_luma - dot(LUMA, reference_at(x, y + 1));
            let their_next = warped_at(x, y + 1);
            let their_below = usable(their_next.x) ? their_luma - dot(LUMA, their_next) : our_below;
            our_detail += our_below * our_below;
            their_detail += their_below * their_below;
            our_left = our_luma;
            their_left = their_luma;
        }
    }
    let mean = ours / WINDOW_PIXELS;
    let texture = max(ours_squared / WINDOW_PIXELS - mean * mean, float3(0.0));
    let apart = theirs / WINDOW_PIXELS - mean;
    let spread = params.alpha * max(mean, float3(0.0)) + params.sigma_sq + ALIASING * texture + 1e-12;
    let strays = apart * apart / spread;
    let agrees = 1.0 - smoothstep(MOVED_FROM, MOVED_AT, sqrt(max(strays.x, max(strays.y, strays.z))));
    // Resampling between pixels smooths grain, which would read as a frame's lost detail.
    let grain = dot(LUMA, params.alpha * max(mean, float3(0.0)) + params.sigma_sq) * GRAIN_DETAIL;
    let detail = our_detail - grain;
    let kept = detail > 0.0 ? saturate(their_detail / (detail * SHARP_ENOUGH)) : 1.0;
    trust[here] = agrees * kept * kept;
}

float trust_at(int x, int y)
{
    let cx = uint(clamp(x, 0, int(params.width) - 1));
    let cy = uint(clamp(y, 0, int(params.height) - 1));
    return trust[wide_at<Drawn>(cx, cy, measured<Drawn>(params.width)).n];
}

[shader("compute")]
[numthreads(8, 8, 1)]
void average_accumulate(uint3 gid : SV_DispatchThreadID)
{
    if (gid.x >= params.output_width || gid.y >= params.output_height) { return; }
    let x = int(gid.x) + params.output_left;
    let y = int(gid.y) + params.output_top;
    let light = warped_at(x, y);
    if (!usable(light.x)) { return; }
    // The least trust around, or a subject's edge, which its own texture lets pass, leaves a halo.
    float weight = 1.0;
    for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) { weight = min(weight, trust_at(x + i * WINDOW, y + j * WINDOW)); }
    }
    let at = wide_at<Drawn>(gid.x, gid.y, measured<Drawn>(params.output_width)) * 4;
    sums[at] += weight * light.x;
    sums[at + 1] += weight * light.y;
    sums[at + 2] += weight * light.z;
    sums[at + 3] += weight;
}

uint3 settled(uint pixel)
{
    let x = int(pixel % params.output_width) + params.output_left;
    let y = int(pixel / params.output_width) + params.output_top;
    let at = wide<Drawn>(pixel) * 4;
    let light = (reference_at(x, y) + float3(sums[at], sums[at + 1], sums[at + 2])) / (1.0 + sums[at + 3]);
    return bits_of(max(light, float3(0.0)) * FULL_SCALE);
}

[shader("compute")]
[numthreads(64, 1, 1)]
void average_settle(uint3 id : SV_DispatchThreadID)
{
    let pixels = params.output_width * params.output_height;
    let first = linear(id) * 2;
    if (first >= pixels) { return; }
    let paired = first + 1 < pixels;
    let second = paired ? settled(first + 1) : uint3(0);
    store_pair(averaged, wide<Drawn>(first), settled(first), second, paired, false);
}

// `average::LIGHTS` and `average::STEPS`.
static const uint LIGHTS = 12;
static const uint STEPS = 160;
static const float STEPS_PER_OCTAVE = 4.0;
static const float LEAST_OCTAVE = -40.0;
// Light this near black or full scale is held by the clip, where 2 frames agree whatever their noise.
static const float UNHELD_FROM = 0.001;
static const float UNHELD_TO = 0.95;

// `average::RATIO_STEPS` and `average::RATIO_STEPS_PER_OCTAVE`, centred on a ratio of 1.
static const uint RATIO_STEPS = 1921;
static const float RATIO_STEPS_PER_OCTAVE = 480.0;

// The means of the reference and the frame over the windows laid edge to edge, or false where the
// frame does not cover one.
bool window_means(uint2 at, out float3 ours, out float3 theirs)
{
    ours = float3(0.0);
    theirs = float3(0.0);
    let left = int(at.x) * WINDOW_SIDE;
    let top = int(at.y) * WINDOW_SIDE;
    if (left + WINDOW_SIDE > int(params.width) || top + WINDOW_SIDE > int(params.height)) { return false; }
    for (int j = 0; j < WINDOW_SIDE; j++) {
        for (int i = 0; i < WINDOW_SIDE; i++) {
            let f = warped_at(left + i, top + j);
            if (!usable(f.x)) { return false; }
            ours += reference_at(left + i, top + j);
            theirs += f;
        }
    }
    ours /= WINDOW_PIXELS;
    theirs /= WINDOW_PIXELS;
    return true;
}

// The reference's light over the frame's, as a histogram in octaves.
[shader("compute")]
[numthreads(8, 8, 1)]
void average_ratios(uint3 gid : SV_DispatchThreadID)
{
    float3 ours;
    float3 theirs;
    if (!window_means(gid.xy, ours, theirs)) { return; }
    let our_luma = dot(LUMA, ours);
    let their_luma = dot(LUMA, theirs);
    if (min(our_luma, their_luma) < UNHELD_FROM || max(our_luma, their_luma) > UNHELD_TO) { return; }
    let step = log2(our_luma / their_luma) * RATIO_STEPS_PER_OCTAVE + float(RATIO_STEPS / 2);
    differences[uint(clamp(round(step), 0.0, float(RATIO_STEPS - 1)))].add(1);
}

// How far apart the frame and the reference are, as a histogram of the squared difference of their
// window means at each light.
[shader("compute")]
[numthreads(8, 8, 1)]
void average_differences(uint3 gid : SV_DispatchThreadID)
{
    float3 ours;
    float3 theirs;
    if (!window_means(gid.xy, ours, theirs)) { return; }
    [ForceUnroll]
    for (uint channel = 0; channel < 3; channel++) {
        let level = ours[channel];
        if (level < UNHELD_FROM || level > UNHELD_TO) { continue; }
        let apart = theirs[channel] - level;
        let octave = log2(max(apart * apart, exp2(LEAST_OCTAVE)));
        let step = min(uint(max((octave - LEAST_OCTAVE) * STEPS_PER_OCTAVE, 0.0)), STEPS - 1);
        let bin = min(uint(sqrt(level) * float(LIGHTS)), LIGHTS - 1);
        differences[bin * STEPS + step].add(1);
    }
}
