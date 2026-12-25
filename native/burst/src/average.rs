//! Finished frames of one scene averaged onto their reference (`slang/average.slang`).
//!
//! A JPEG or a HEIC has no photosites for `merge` to gather, so each frame is resampled whole onto the
//! reference's pixels, where the same aligner places it, and averaged in light.

use crate::Offset;
use crate::align::{Exposure, Pyramid, Search, measure};
use denoise::galosh::NoiseModel;
use gpu::compute::Kernel;
use gpu::dispatch::Whole;
use gpu::{Buffer, Gpu};
use mosaic::condition::Mosaic;
use units::px::{At, Rect, Sensor, Span};

#[repr(C)]
#[derive(Clone, Copy, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct Params {
    width: u32,
    height: u32,
    frame_width: u32,
    frame_height: u32,
    reference_left: i32,
    reference_top: i32,
    frame_left: i32,
    frame_top: i32,
    grid_left: i32,
    grid_top: i32,
    grid_width: u32,
    grid_height: u32,
    tile: u32,
    gain: f32,
    alpha: f32,
    sigma_sq: f32,
    output_left: i32,
    output_top: i32,
    output_width: u32,
    output_height: u32,
}

#[cfg(test)]
pub(crate) fn block() -> usize {
    std::mem::size_of::<Params>()
}

/// `average.slang`'s `LIGHTS`, `STEPS`, `STEPS_PER_OCTAVE`, `LEAST_OCTAVE` and `WINDOW_SIDE`.
const LIGHTS: usize = 12;
const STEPS: usize = 160;
const STEPS_PER_OCTAVE: f64 = 4.0;
const LEAST_OCTAVE: f64 = -40.0;
const WINDOW_SIDE: usize = 5;

/// The median of a squared normal deviate, as a share of its variance.
const MEDIAN_OF_SQUARED: f64 = 0.4549;
const FEWEST_WINDOWS: u32 = 100;
/// What 8-bit rounding alone leaves between two frames' windows.
const ROUNDING_ALPHA: f64 = 4e-7;

/// `average.slang`'s `RATIO_STEPS` and `RATIO_STEPS_PER_OCTAVE`.
const RATIO_STEPS: usize = 1921;
const RATIO_STEPS_PER_OCTAVE: f64 = 480.0;

/// How far past the window the field is measured: `regularize` reads 2 tiles either side of one.
const FIELD_MARGIN: Span<Sensor> = Span::exact(2 * crate::align::TILE.raw());

/// How far past the window the reference is read, and another frame past where its prior puts it.
pub const REFERENCE_MARGIN: Span<Sensor> =
    Span::exact(crate::align::REFERENCE_MARGIN.raw() + FIELD_MARGIN.raw());

pub fn frame_margin() -> Span<Sensor> {
    Span::exact(crate::align::frame_margin(Search::AROUND_PRIOR).raw() + FIELD_MARGIN.raw())
}

pub const SUMS_PER_PIXEL: usize = 4;

/// What averaging holds on the device per pixel of a window: both frames' halves, their lumas and
/// pyramids, the warped frame, its trust, the sums and the average.
pub const WORKING_BYTES_PER_PIXEL: f64 =
    4.0 * (1.5 + 1.5 + 2.0 * (1.0 + 1.0 + 0.25 + 0.0625 + 0.015625) + 3.0 + 1.0 + 4.0 + 1.5);

/// One finished frame's region: packed scene-linear halves, three to a pixel.
#[derive(Clone, Copy)]
pub struct Frame<'a> {
    pub samples: &'a Buffer,
    pub width: usize,
    pub height: usize,
    pub origin: At<Sensor>,
}

#[derive(Clone, Copy)]
enum Entry {
    Luma,
    Warp,
    Trust,
    Accumulate,
    Settle,
    Ratios,
    Differences,
}

fn kernel(gpu: &'static Gpu, entry: Entry) -> &'static Kernel {
    use gpu::compute::{READ, UNIFORM, WRITE};
    static BUILT: [gpu::Cache<Kernel>; Entry::Differences as usize + 1] =
        [const { gpu::Cache::new() }; Entry::Differences as usize + 1];
    let (name, bindings): (&str, &[(u32, wgpu::BufferBindingType)]) = match entry {
        Entry::Luma => ("average_luma", &[(0, UNIFORM), (2, READ), (4, WRITE)]),
        Entry::Warp => (
            "average_warp",
            &[(0, UNIFORM), (2, READ), (3, READ), (5, WRITE)],
        ),
        Entry::Trust => (
            "average_trust",
            &[(0, UNIFORM), (1, READ), (3, READ), (5, WRITE), (6, WRITE)],
        ),
        Entry::Accumulate => (
            "average_accumulate",
            &[(0, UNIFORM), (5, WRITE), (6, WRITE), (7, WRITE)],
        ),
        Entry::Settle => (
            "average_settle",
            &[(0, UNIFORM), (1, READ), (7, WRITE), (8, WRITE)],
        ),
        Entry::Ratios => (
            "average_ratios",
            &[(0, UNIFORM), (1, READ), (5, WRITE), (9, WRITE)],
        ),
        Entry::Differences => (
            "average_differences",
            &[(0, UNIFORM), (1, READ), (5, WRITE), (9, WRITE)],
        ),
    };
    BUILT[entry as usize].get(gpu, || {
        gpu::compute::kernel(gpu, name, shaders::AVERAGE.source, bindings, &[])
    })
}

fn storage(gpu: &Gpu, label: &'static str, words: usize) -> Buffer {
    gpu.own_buffer(&wgpu::BufferDescriptor {
        label: Some(label),
        size: (words.max(1) * 4) as u64,
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation: false,
    })
}

fn dispatch(
    gpu: &'static Gpu,
    entry: Entry,
    params: &Params,
    buffers: &[(u32, &Buffer)],
    groups: [u32; 3],
) {
    let kernel = kernel(gpu, entry);
    let mut recording = gpu.record();
    let uniform = recording.init(&wgpu::util::BufferInitDescriptor {
        label: Some("average params"),
        contents: bytemuck::bytes_of(params),
        usage: wgpu::BufferUsages::UNIFORM,
    });
    let mut entries = vec![wgpu::BindGroupEntry {
        binding: 0,
        resource: uniform.as_entire_binding(),
    }];
    for (binding, buffer) in buffers {
        recording.holding(buffer);
        entries.push(wgpu::BindGroupEntry {
            binding: *binding,
            resource: buffer.as_entire_binding(),
        });
    }
    let group = gpu.bind_group(&wgpu::BindGroupDescriptor {
        label: Some("average"),
        layout: &kernel.layout,
        entries: &entries,
    });
    recording.dispatch(groups, Whole::Measured, |pass| {
        pass.set_pipeline(&kernel.pipeline);
        pass.set_bind_group(0, &group, &[]);
    });
    recording.submit();
}

fn over(width: usize, height: usize) -> [u32; 3] {
    [(width as u32).div_ceil(8), (height as u32).div_ceil(8), 1]
}

fn luma_of(gpu: &'static Gpu, frame: Frame<'_>) -> Mosaic {
    let buffer = storage(gpu, "average luma", frame.width * frame.height);
    dispatch(
        gpu,
        Entry::Luma,
        &Params {
            frame_width: frame.width as u32,
            frame_height: frame.height as u32,
            ..Params::default()
        },
        &[(2, frame.samples), (4, &buffer)],
        over(frame.width, frame.height),
    );
    Mosaic {
        buffer,
        width: frame.width,
        height: frame.height,
    }
}

/// A rendering rolls its highlights off below its ceiling, so nothing in one is marked clipped.
fn unclipped(gain: f32) -> Exposure {
    Exposure {
        gain,
        ceilings: [f32::MAX; 4],
    }
}

/// The reference, and `window` of it, stated among its photograph's pixels, that frames are averaged
/// over.
pub struct Average<'a> {
    reference: Frame<'a>,
    window: Rect<Sensor>,
    pyramid: Pyramid,
    sums: Buffer,
}

impl<'a> Average<'a> {
    pub fn new(gpu: &'static Gpu, reference: Frame<'a>, window: Rect<Sensor>) -> Average<'a> {
        let (_, _, width, height) = window.raw();
        Average {
            pyramid: Pyramid::of(gpu, &luma_of(gpu, reference), unclipped(1.0)),
            sums: storage(gpu, "average sums", width * height * SUMS_PER_PIXEL),
            reference,
            window,
        }
    }

    /// This average with the frames another one's [`Average::sums`] counted already in it: a stack
    /// comes out the same however it is split.
    pub fn counting_on(self, gpu: &'static Gpu, sums: &[f32]) -> Average<'a> {
        Average {
            sums: gpu.own_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("average sums"),
                contents: bytemuck::cast_slice(sums),
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC,
            }),
            ..self
        }
    }

    /// `SUMS_PER_PIXEL` a pixel of the window: every frame's weighed light, and its weight.
    pub async fn sums(&self, gpu: &'static Gpu) -> Option<Vec<f32>> {
        let (_, _, width, height) = self.window.raw();
        gpu::read_floats(gpu, &self.sums, width * height * SUMS_PER_PIXEL).await
    }

    /// Counts `frame` in where the aligner puts it, `gain` carrying its light onto the reference's.
    pub fn add(
        &self,
        gpu: &'static Gpu,
        frame: Frame<'_>,
        gain: f32,
        noise: NoiseModel,
        prior_at: impl Fn(f64, f64) -> Offset,
    ) {
        let (params, warped, field) = self.warped(gpu, frame, gain, prior_at);
        let params = Params {
            alpha: noise.alpha,
            sigma_sq: noise.sigma_sq,
            ..params
        };
        let (width, height) = (self.reference.width, self.reference.height);
        let trust = storage(gpu, "average trust", width * height);
        dispatch(
            gpu,
            Entry::Trust,
            &params,
            &[
                (1, self.reference.samples),
                (3, &field),
                (5, &warped),
                (6, &trust),
            ],
            over(width, height),
        );
        dispatch(
            gpu,
            Entry::Accumulate,
            &params,
            &[(5, &warped), (6, &trust), (7, &self.sums)],
            over(params.output_width as usize, params.output_height as usize),
        );
    }

    /// The average of the window into `averaged`, packed as the frames are.
    pub fn settle(&self, gpu: &'static Gpu, averaged: &Buffer) {
        let params = self.params();
        let pixels = params.output_width as usize * params.output_height as usize;
        let (across, down) = gpu::compute::groups(pixels.div_ceil(2));
        dispatch(
            gpu,
            Entry::Settle,
            &params,
            &[(1, self.reference.samples), (7, &self.sums), (8, averaged)],
            [across, down, 1],
        );
    }

    /// How far apart `frame` and the reference are where nothing moved, which is what [`Average::add`]
    /// judges a frame by. Measured rather than modelled: a camera's own denoise and compression leave
    /// noise no photosite's statistics describe.
    pub async fn noise_against(
        &self,
        gpu: &'static Gpu,
        frame: Frame<'_>,
        gain: f32,
        prior_at: impl Fn(f64, f64) -> Offset,
    ) -> Option<NoiseModel> {
        let (params, warped, _) = self.warped(gpu, frame, gain, prior_at);
        let counts = self
            .counted(gpu, Entry::Differences, &params, &warped, LIGHTS * STEPS)
            .await?;
        Some(noise_of(&counts))
    }

    /// What carries `frame`'s light onto the reference's. Measured rather than read off the headers: a
    /// phone renders two exposures of a scene alike, and a camera's tone curve bends the difference.
    pub async fn gain_against(
        &self,
        gpu: &'static Gpu,
        frame: Frame<'_>,
        prior_at: impl Fn(f64, f64) -> Offset,
    ) -> Option<f64> {
        let (params, warped, _) = self.warped(gpu, frame, 1.0, prior_at);
        let counts = self
            .counted(gpu, Entry::Ratios, &params, &warped, RATIO_STEPS)
            .await?;
        let octaves =
            (median_of(&counts)? as f64 - (RATIO_STEPS / 2) as f64) / RATIO_STEPS_PER_OCTAVE;
        Some(octaves.exp2())
    }

    async fn counted(
        &self,
        gpu: &'static Gpu,
        entry: Entry,
        params: &Params,
        warped: &Buffer,
        bins: usize,
    ) -> Option<Vec<u32>> {
        let counts = storage(gpu, "average counts", bins);
        dispatch(
            gpu,
            entry,
            params,
            &[(1, self.reference.samples), (5, warped), (9, &counts)],
            over(
                self.reference.width / WINDOW_SIDE,
                self.reference.height / WINDOW_SIDE,
            ),
        );
        gpu::read_pod::<u32>(gpu, &counts, bins).await
    }

    fn params(&self) -> Params {
        let (reference_left, reference_top) = self.reference.origin.raw();
        let (left, top, width, height) = self.window.raw();
        Params {
            width: self.reference.width as u32,
            height: self.reference.height as u32,
            reference_left: reference_left as i32,
            reference_top: reference_top as i32,
            tile: crate::align::TILE.raw() as u32,
            output_left: (left - reference_left) as i32,
            output_top: (top - reference_top) as i32,
            output_width: width as u32,
            output_height: height as u32,
            ..Params::default()
        }
    }

    /// `frame` on the reference's pixels, and the field that put it there.
    fn warped(
        &self,
        gpu: &'static Gpu,
        frame: Frame<'_>,
        gain: f32,
        prior_at: impl Fn(f64, f64) -> Offset,
    ) -> (Params, Buffer, Buffer) {
        let (left, top, width, height) = self.window.raw();
        let margin = FIELD_MARGIN.raw();
        let (before_x, before_y) = (left.min(margin), top.min(margin));
        // Wider than the window: its outermost tiles are regularised against their neighbours, which
        // have to be there in every window that reads them or the windows disagree at the join.
        let around = Rect::exact(
            left - before_x,
            top - before_y,
            before_x + width + margin,
            before_y + height + margin,
        );
        let field = measure(
            gpu,
            &self.pyramid,
            &luma_of(gpu, frame),
            unclipped(gain),
            self.reference.origin,
            frame.origin,
            around,
            prior_at,
            Search::AROUND_PRIOR,
        );
        let (frame_left, frame_top) = frame.origin.raw();
        let params = Params {
            frame_width: frame.width as u32,
            frame_height: frame.height as u32,
            frame_left: frame_left as i32,
            frame_top: frame_top as i32,
            grid_left: field.left,
            grid_top: field.top,
            grid_width: field.width as u32,
            grid_height: field.height as u32,
            gain,
            ..self.params()
        };
        let (width, height) = (self.reference.width, self.reference.height);
        let warped = storage(gpu, "average warped", width * height * 3);
        dispatch(
            gpu,
            Entry::Warp,
            &params,
            &[(2, frame.samples), (3, &field.buffer), (5, &warped)],
            over(width, height),
        );
        (params, warped, field.buffer)
    }
}

/// The bin half of `counts` lies either side of, or None of too few to say.
fn median_of(counts: &[u32]) -> Option<usize> {
    let total: u32 = counts.iter().sum();
    if total < FEWEST_WINDOWS {
        return None;
    }
    let mut seen = 0;
    counts.iter().position(|count| {
        seen += count;
        seen * 2 >= total
    })
}

/// The line through each light's median squared difference, each weighed by its own size.
fn noise_of(counts: &[u32]) -> NoiseModel {
    let mut sums = [0.0f64; 5];
    for (bin, steps) in counts.chunks_exact(STEPS).enumerate() {
        let Some(median) = median_of(steps) else {
            continue;
        };
        let squared = ((median as f64 + 0.5) / STEPS_PER_OCTAVE + LEAST_OCTAVE).exp2();
        let light = ((bin as f64 + 0.5) / LIGHTS as f64).powi(2);
        let variance = (squared / MEDIAN_OF_SQUARED).max(ROUNDING_ALPHA * light);
        let (x, one) = (light / variance, 1.0 / variance);
        for (sum, term) in sums.iter_mut().zip([x * x, x * one, one * one, x, one]) {
            *sum += term;
        }
    }
    let [xx, xo, oo, x, o] = sums;
    let determinant = xx * oo - xo * xo;
    let through_black = (if xx > 0.0 { x / xx } else { 0.0 }, 0.0);
    let (alpha, sigma_sq) = match determinant > 1e-9 * xx * oo {
        false => through_black,
        true => match (
            (x * oo - o * xo) / determinant,
            (o * xx - x * xo) / determinant,
        ) {
            // A tone curve's shoulder holds less noise than its shadows.
            (alpha, _) if alpha < 0.0 => (0.0, o / oo),
            (_, sigma_sq) if sigma_sq < 0.0 => through_black,
            fitted => fitted,
        },
    };
    NoiseModel {
        alpha: alpha.max(ROUNDING_ALPHA) as f32,
        sigma_sq: sigma_sq as f32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WIDTH: usize = 640;
    const HEIGHT: usize = 512;
    const SHIFTS: [[f64; 2]; 7] = [
        [2.3, -1.6],
        [-3.7, 2.2],
        [0.5, 4.4],
        [5.1, 0.8],
        [-1.4, -4.9],
        [3.6, 3.3],
        [-5.2, -0.7],
    ];

    fn scene(x: f64, y: f64, channel: usize) -> f64 {
        0.3 + 0.08 * (x * 0.091).sin()
            + 0.07 * (y * 0.073).cos()
            + 0.05 * ((x + y) * 0.31).sin()
            + 0.03 * (x * 0.6).sin() * (y * 0.5).cos()
            + channel as f64 * 0.02
    }

    fn hashed(seed: &mut u64) -> f64 {
        *seed = seed.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = *seed;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn shot(
        gpu: &'static Gpu,
        moved: [f64; 2],
        sigma: f64,
        seed: u64,
        subject: Option<[usize; 2]>,
    ) -> Buffer {
        lit(gpu, 1.0, moved, sigma, seed, subject)
    }

    /// The scene at `exposure`, its noise as an in-camera denoise leaves it, a 2x2 box over white,
    /// `sigma` of it per pixel.
    fn lit(
        gpu: &'static Gpu,
        exposure: f64,
        moved: [f64; 2],
        sigma: f64,
        seed: u64,
        subject: Option<[usize; 2]>,
    ) -> Buffer {
        let mut seed = seed;
        let white: Vec<f64> = (0..(WIDTH + 1) * (HEIGHT + 1) * 3)
            .map(|_| (hashed(&mut seed) - 0.5) * 12f64.sqrt())
            .collect();
        let grain = |x: usize, y: usize, c: usize| white[(y * (WIDTH + 1) + x) * 3 + c];
        let samples: Vec<u16> = (0..WIDTH * HEIGHT * 3)
            .map(|at| {
                let (x, y, c) = (at / 3 % WIDTH, at / 3 / WIDTH, at % 3);
                let noise = 0.5
                    * (grain(x, y, c)
                        + grain(x + 1, y, c)
                        + grain(x, y + 1, c)
                        + grain(x + 1, y + 1, c));
                let on_subject =
                    subject.is_some_and(|[sx, sy]| x.abs_diff(sx) < 24 && y.abs_diff(sy) < 24);
                let light = match on_subject {
                    true => 0.75,
                    false => scene(x as f64 - moved[0], y as f64 - moved[1], c),
                };
                shaders_half(exposure * light + sigma * noise)
            })
            .collect();
        uploaded(gpu, &samples)
    }

    fn uploaded(gpu: &'static Gpu, samples: &[u16]) -> Buffer {
        gpu.own_buffer_init(&wgpu::util::BufferInitDescriptor {
            label: Some("a finished frame"),
            contents: bytemuck::cast_slice(samples),
            usage: wgpu::BufferUsages::STORAGE,
        })
    }

    /// `light` under white grain, the same in every channel.
    fn grainy(gpu: &'static Gpu, sigma: f64, seed: u64, light: impl Fn(f64, f64) -> f64) -> Buffer {
        let mut seed = seed;
        let samples: Vec<u16> = (0..WIDTH * HEIGHT)
            .flat_map(|at| {
                let noise = (hashed(&mut seed) - 0.5) * 12f64.sqrt();
                let (x, y) = ((at % WIDTH) as f64, (at / WIDTH) as f64);
                [shaders_half(light(x, y) + sigma * noise); 3]
            })
            .collect();
        uploaded(gpu, &samples)
    }

    fn of(samples: &Buffer) -> Frame<'_> {
        Frame {
            samples,
            width: WIDTH,
            height: HEIGHT,
            origin: At::ORIGIN,
        }
    }

    /// `value` in [0, 1) as a half's bits, truncated.
    fn shaders_half(value: f64) -> u16 {
        let bits = (value.clamp(1e-4, 0.999) as f32).to_bits();
        ((bits - (112 << 23)) >> 13) as u16
    }

    fn value_of(half: u16) -> f64 {
        f64::from(f32::from_bits((u32::from(half) << 13) + (112 << 23)))
    }

    fn averaged(gpu: &'static Gpu, sigma: f64, subject: bool) -> (Vec<f64>, Vec<f64>) {
        let window = Rect::exact(64, 64, WIDTH - 128, HEIGHT - 128);
        let first = shot(gpu, [0.0, 0.0], sigma, 1, None);
        let average = Average::new(gpu, of(&first), window);
        let still = |_: f64, _: f64| Offset::exactly(0.0, 0.0);
        let mut noise = None;
        for (at, moved) in SHIFTS.into_iter().enumerate() {
            let subject = subject.then_some([200 + 40 * at, 256]);
            let frame = shot(gpu, moved, sigma, 100 + at as u64, subject);
            if noise.is_none() {
                noise = pollster::block_on(average.noise_against(gpu, of(&frame), 1.0, still));
            }
            average.add(gpu, of(&frame), 1.0, noise.expect("a noise"), still);
        }
        let (_, _, width, height) = window.raw();
        let merged = settled(gpu, &average);
        let mut seeded = Vec::with_capacity(merged.len());
        for y in 0..height {
            for x in 0..width {
                for c in 0..3 {
                    seeded.push(scene((x + 64) as f64, (y + 64) as f64, c));
                }
            }
        }
        (merged, seeded)
    }

    /// What [`Average::noise_against`] states for white grain of `sigma` a pixel.
    fn between_windows(sigma: f64) -> NoiseModel {
        NoiseModel {
            alpha: 0.0,
            sigma_sq: (2.0 * sigma * sigma / (WINDOW_SIDE * WINDOW_SIDE) as f64) as f32,
        }
    }

    fn settled(gpu: &'static Gpu, average: &Average<'_>) -> Vec<f64> {
        let (_, _, width, height) = average.window.raw();
        let words = (width * height * 3).div_ceil(2);
        let out = storage(gpu, "averaged", words);
        average.settle(gpu, &out);
        pollster::block_on(gpu::read_pod::<u32>(gpu, &out, words))
            .expect("a readback")
            .into_iter()
            .flat_map(|word| [word as u16, (word >> 16) as u16])
            .map(value_of)
            .collect()
    }

    fn rms(ours: &[f64], truth: &[f64]) -> f64 {
        let sum: f64 = ours.iter().zip(truth).map(|(a, b)| (a - b).powi(2)).sum();
        (sum / truth.len() as f64).sqrt()
    }

    #[test]
    fn eight_finished_frames_average_most_of_their_noise_away() {
        let Some(gpu) = gpu::device() else {
            return;
        };
        for sigma in [0.01, 0.03] {
            let (merged, truth) = averaged(gpu, sigma, false);
            let left = rms(&merged, &truth) / sigma;
            println!("sigma {sigma}: {left:.3} of the noise left");
            assert!(left < 0.5, "{left:.3} of the noise is left at {sigma}");
        }
    }

    /// Grain landing between pixels comes out smoothed, which is not a frame having lost its detail,
    /// even where the noise model states only part of the grain there is.
    #[test]
    fn grain_half_a_pixel_off_still_counts() {
        let Some(gpu) = gpu::device() else {
            return;
        };
        let sigma = 0.02;
        let slow = |x: f64, y: f64| 0.4 + 0.1 * (x * 0.08).sin() * (y * 0.07).cos();
        let window = Rect::exact(64, 64, WIDTH - 128, HEIGHT - 128);
        let first = grainy(gpu, sigma, 1, slow);
        let average = Average::new(gpu, of(&first), window);
        let stated = between_windows(sigma);
        let understated = NoiseModel {
            sigma_sq: stated.sigma_sq / 3.0,
            ..stated
        };
        for seed in 2..9 {
            let frame = grainy(gpu, sigma, seed, |x, y| slow(x - 0.5, y - 0.5));
            let half = |_: f64, _: f64| Offset::exactly(0.5, 0.5);
            average.add(gpu, of(&frame), 1.0, understated, half);
        }
        let merged = settled(gpu, &average);
        let (_, _, width, _) = window.raw();
        let truth: Vec<f64> = (0..merged.len())
            .map(|at| slow((at / 3 % width + 64) as f64, (at / 3 / width + 64) as f64))
            .collect();
        let left = rms(&merged, &truth) / sigma;
        println!("{left:.3} of the noise left");
        assert!(left < 0.3, "{left:.3} of the noise is left");
    }

    #[test]
    fn frames_that_lost_the_references_detail_do_not_soften_it() {
        let Some(gpu) = gpu::device() else {
            return;
        };
        let texture = |contrast: f64| {
            move |x: f64, y: f64| 0.4 + contrast * (x * 1.3).sin() * (y * 1.1).cos()
        };
        // The second is texture not far clear of its grain.
        for sigma in [0.005, 0.012] {
            let window = Rect::exact(64, 64, WIDTH - 128, HEIGHT - 128);
            let first = grainy(gpu, sigma, 1, texture(0.1));
            let average = Average::new(gpu, of(&first), window);
            for seed in 2..9 {
                let shaken = grainy(gpu, sigma, seed, texture(0.02));
                let still = |_: f64, _: f64| Offset::exactly(0.0, 0.0);
                average.add(gpu, of(&shaken), 1.0, between_windows(sigma), still);
            }
            let merged = settled(gpu, &average);
            let kept = rms(&merged, &vec![0.4; merged.len()]) / 0.05;
            println!("{kept:.3} of the contrast kept at {sigma}");
            assert!(kept > 0.9, "{kept:.3} of the contrast is kept at {sigma}");
        }
    }

    #[test]
    fn a_frames_gain_is_measured_off_its_light() {
        let Some(gpu) = gpu::device() else {
            return;
        };
        let first = shot(gpu, [0.0, 0.0], 0.01, 1, None);
        let average = Average::new(gpu, of(&first), Rect::exact(0, 0, WIDTH, HEIGHT));
        for light in [1.0, 0.8] {
            let dimmer = lit(gpu, light, [2.3, -1.6], 0.01, 2, None);
            let still = |_: f64, _: f64| Offset::exactly(0.0, 0.0);
            let gain =
                pollster::block_on(average.gain_against(gpu, of(&dimmer), still)).expect("a gain");
            assert!((gain * light - 1.0).abs() < 0.005, "{gain} at {light}");
        }
    }

    #[test]
    fn a_subject_crossing_the_other_frames_leaves_no_ghost() {
        let Some(gpu) = gpu::device() else {
            return;
        };
        let sigma = 0.01;
        let (merged, truth) = averaged(gpu, sigma, true);
        let worst = merged
            .iter()
            .zip(&truth)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0, f64::max);
        println!("worst {worst:.3}, rms {:.4}", rms(&merged, &truth));
        assert!(worst < 8.0 * sigma, "a ghost of {worst:.3}");
    }

    /// Noise that falls towards white, as a tone curve's shoulder leaves it, allows the shadows theirs.
    #[test]
    fn noise_that_falls_with_light_is_not_read_as_none_in_the_shadows() {
        let mut counts = vec![0u32; LIGHTS * STEPS];
        for bin in 0..LIGHTS {
            let variance = 1e-4 * (1.0 - 0.6 * bin as f64 / LIGHTS as f64);
            let octave = (variance * MEDIAN_OF_SQUARED).log2();
            counts[bin * STEPS + ((octave - LEAST_OCTAVE) * STEPS_PER_OCTAVE) as usize] = 1000;
        }
        let model = noise_of(&counts);
        let shadows = f64::from(model.alpha) * 0.02 + f64::from(model.sigma_sq);
        assert!(shadows > 3e-5, "the shadows are allowed {shadows:e}");
    }

    #[test]
    fn the_histogram_is_the_shape_its_shader_fills() {
        let shader = include_str!("../../../slang/average.slang");
        for line in [
            format!("static const uint LIGHTS = {LIGHTS};"),
            format!("static const uint STEPS = {STEPS};"),
            format!("static const float STEPS_PER_OCTAVE = {STEPS_PER_OCTAVE:.1};"),
            format!("static const float LEAST_OCTAVE = {LEAST_OCTAVE:.1};"),
            format!("static const int WINDOW = {};", WINDOW_SIDE / 2),
            format!("static const uint RATIO_STEPS = {RATIO_STEPS};"),
            format!("static const float RATIO_STEPS_PER_OCTAVE = {RATIO_STEPS_PER_OCTAVE:.1};"),
        ] {
            assert!(
                shader.contains(&line),
                "average.slang does not say `{line}`"
            );
        }
    }
}
