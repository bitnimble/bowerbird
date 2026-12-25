//! A stack of finished pictures averaged once for a render, its windows cut from the answer.
//!
//! A JPEG has no region decode, so a picture is opened whole whatever is wanted of it. Where scratch
//! files can hold them, each is opened once for all the tiles of the average, in blocks of as many
//! frames as [`MOST_DISK_BYTES`] holds: between blocks the tiles' running sums are what is kept.

use crate::linearise::{BYTE_CODES, WORD_CODES};
use crate::rendered::Held;
use crate::scratch::{Plane, Tile};
use crate::view::{Scale, View};
use burst::Taken;
use burst::average::{Average, REFERENCE_MARGIN, SUMS_PER_PIXEL, frame_margin};
use composition::Composition;
use denoise::galosh::{NoiseFit, NoiseModel};
use std::io::Read;
use std::path::Path;
use units::px::{At, Photograph, Rect, Sensor, Size, Span};

/// The most a merge keeps on disk at once: the reference, the average, the sums and a block of frames.
pub const MOST_DISK_BYTES: u64 = 2 << 30;

/// The most frames in a block: each keeps its gain map on the device.
const MOST_KEPT: usize = 16;

/// What one tile of the average may hold on the device, and one whose frames are decoded for it.
const TILE_BYTES: f64 = 256.0 * 1024.0 * 1024.0;
const DECODED_TILE_BYTES: f64 = 2.0 * TILE_BYTES;
const LEAST_TILE: usize = 256;

/// Three half floats, as [`colour::resident::Resident`] packs them.
const AVERAGED_PIXEL_BYTES: usize = 6;
const SUMS_PIXEL_BYTES: usize = SUMS_PER_PIXEL * 4;

/// The side of the middle of the picture its frames are compared over.
const MEASURED_OVER: Span<Photograph> = Span::exact(2048);
const FRAMES_MEASURED: usize = 8;

#[derive(Debug)]
enum Failed {
    /// The scratch files, which the merge can do without.
    Disk(std::io::Error),
    Merge(String),
}

impl From<std::io::Error> for Failed {
    fn from(error: std::io::Error) -> Failed {
        Failed::Disk(error)
    }
}

impl From<String> for Failed {
    fn from(why: String) -> Failed {
        Failed::Merge(why)
    }
}

impl From<Failed> for String {
    fn from(failed: Failed) -> String {
        match failed {
            Failed::Disk(why) => format!("a merge's scratch file could not be used: {why}"),
            Failed::Merge(why) => why,
        }
    }
}

/// A rectangle of one picture, decoded, and where it starts in the pixels it was decoded to.
struct Region {
    resident: colour::resident::Resident,
    window: Rect<Photograph>,
    step: usize,
}

impl Region {
    /// `view`'s window of `held` with `margin` of its decoded pixels around it, where the picture has
    /// them.
    fn around(held: &Held, view: View, margin: usize) -> Option<Region> {
        let step = step_of(view.scale);
        let (photo_w, photo_h) = held.size().raw();
        let (x, y, width, height) = view.window.raw();
        // A whole number of decoded pixels before the window, so its own land on the region's grid.
        let before = |at: usize| margin.min(at / step) * step;
        let (left, top) = (x - before(x), y - before(y));
        let right = (x + width + margin * step).min(photo_w);
        let bottom = (y + height + margin * step).min(photo_h);
        let window = Rect::exact(left, top, right - left, bottom - top);
        match held.window(window, view.scale)?.pixels {
            crate::frame::Pixels::Resident(resident) => Some(Region {
                resident,
                window,
                step,
            }),
            _ => None,
        }
    }

    fn origin(&self) -> At<Sensor> {
        let (left, top, _, _) = self.window.raw();
        At::exact(left / self.step, top / self.step)
    }

    /// The region itself, at `Scale::Full`, where its pixels are its photograph's.
    fn whole(&self) -> Rect<Sensor> {
        let (left, top, width, height) = self.window.raw();
        Rect::exact(left, top, width, height)
    }

    fn read(&self) -> burst::average::Frame<'_> {
        burst::average::Frame {
            samples: self.resident.buffer(),
            width: self.resident.width,
            height: self.resident.height,
            origin: self.origin(),
        }
    }
}

fn step_of(scale: Scale) -> usize {
    match scale {
        Scale::Full => 1,
        Scale::Half => 2,
    }
}

/// A stack's pictures: those kept are in scratch files, and any other is opened afresh each time.
struct Frames<'a> {
    paths: &'a [&'a str],
    kept: Vec<Option<Held>>,
}

enum Opened<'a> {
    Kept(&'a Held),
    Fresh(Held),
}

impl std::ops::Deref for Opened<'_> {
    type Target = Held;

    fn deref(&self) -> &Held {
        match self {
            Opened::Kept(held) => held,
            Opened::Fresh(held) => held,
        }
    }
}

impl<'a> Frames<'a> {
    fn of(paths: &'a [&'a str]) -> Frames<'a> {
        Frames {
            paths,
            kept: paths.iter().map(|_| None).collect(),
        }
    }

    fn decoded(&self, at: usize) -> Result<formats::rendered::Read, String> {
        let path = self.paths[at];
        #[cfg(test)]
        tests::DECODED.with_borrow_mut(|decoded| decoded.push(at));
        std::fs::read(path)
            .map_err(|error| error.to_string())
            .and_then(|bytes| formats::rendered::read(&bytes))
            .map_err(|why| format!("{path} could not be read: {why}"))
    }

    /// Keeps `at` in a file under `dir`.
    fn keep(&mut self, at: usize, dir: &Path) -> Result<(), Failed> {
        let read = self.decoded(at)?;
        self.kept[at] = Some(crate::rendered::holding_on_disk(read, dir)?);
        Ok(())
    }

    /// The most any one of the stack can take on disk. Only a JPEG is sure to be 8 bits deep before
    /// it is decoded.
    fn largest_on_disk(&self, recipe: &Composition) -> Result<u64, String> {
        let mut largest = 0;
        for (path, source) in self.paths.iter().zip(&recipe.sources) {
            let mut magic = [0u8; 2];
            std::fs::File::open(path)
                .and_then(|mut file| file.read_exact(&mut magic))
                .map_err(|why| format!("{path} could not be read: {why}"))?;
            let pixel_bytes = match magic {
                [0xFF, 0xD8] => BYTE_CODES,
                _ => WORD_CODES,
            };
            largest = largest.max((source.size[0] * source.size[1] * pixel_bytes) as u64);
        }
        Ok(largest)
    }

    fn drop_kept(&mut self, at: usize) {
        self.kept[at] = None;
    }

    fn open(&self, at: usize) -> Result<Opened<'_>, String> {
        match &self.kept[at] {
            Some(held) => Ok(Opened::Kept(held)),
            None => Ok(Opened::Fresh(crate::rendered::holding(self.decoded(at)?)?)),
        }
    }

    /// `view`'s window of `at` with `margin` around it.
    fn region(&self, at: usize, view: View, margin: usize) -> Result<Region, Failed> {
        let held = self.open(at)?;
        Region::around(&held, view, margin).ok_or_else(|| match &held {
            Opened::Kept(_) => Failed::Disk(std::io::ErrorKind::UnexpectedEof.into()),
            Opened::Fresh(_) => {
                Failed::Merge(format!("{} could not be put on the device", self.paths[at]))
            }
        })
    }

    /// `at` where the recipe puts what `view` shows.
    fn placed(
        &self,
        at: usize,
        view: View,
        prior: burst::Offset,
        recipe: &Composition,
    ) -> Result<Region, Failed> {
        let spread = crate::raw::prior_spread(recipe, at, view, Taken::Placed, prior);
        let margin = frame_margin().raw() + spread.div_ceil(step_of(view.scale));
        self.region(at, crate::raw::placed_at(view, prior), margin)
    }
}

/// Where the recipe says frame `at` sees a place in the reference, both in decoded pixels.
fn prior_of(
    recipe: &Composition,
    at: usize,
    step: usize,
    fallback: burst::Offset,
) -> impl Fn(f64, f64) -> burst::Offset + '_ {
    let step = step as f64;
    move |x, y| {
        let offset =
            burst::prior_at(recipe, at, [x * step, y * step], Taken::Placed).unwrap_or(fallback);
        burst::Offset::exactly(offset.x.raw() / step, offset.y.raw() / step)
    }
}

fn gain_of(recipe: &Composition, at: usize) -> f32 {
    (recipe.sources[at].gain / recipe.sources[recipe.reference].gain) as f32
}

fn priors(recipe: &Composition, view: View) -> Result<Vec<burst::Offset>, String> {
    burst::prior(recipe, view.window, Taken::Placed)
        .ok_or_else(|| "a stack's frame cannot be projected".into())
}

fn device() -> Result<&'static gpu::Gpu, String> {
    gpu::device().ok_or_else(|| render::base::without_a_device("averaging a stack"))
}

/// A stack's average over one window of its reference, and the noise its frames were judged by.
pub struct Averaged {
    samples: Plane,
    view: View,
    pub noise: NoiseFit,
}

impl Averaged {
    /// `view` of the average, as its reference decodes to.
    pub fn tile(&self, view: View) -> Result<crate::frame::Frame, String> {
        let step = step_of(view.scale);
        let (left, top, width, height) = self.view.window.raw();
        let (x, y, wide, tall) = view.window.raw();
        if view.scale != self.view.scale
            || x < left
            || y < top
            || (x - left) / step + wide / step > width / step
            || (y - top) / step + tall / step > height / step
        {
            return Err("the stack was not averaged over this window".into());
        }
        let tile = (
            (x - left) / step,
            (y - top) / step,
            wide / step,
            tall / step,
        );
        let samples: Vec<u16> = self.samples.read(tile).map_err(Failed::Disk)?;
        let resident = colour::resident::Resident::upload(device()?, &samples, tile.2, tile.3);
        Ok(crate::rendered::frame_of(None, resident, view.scale))
    }
}

/// The tiles of `tile_bytes` that `view` is averaged in, in its own decoded pixels.
fn tiles_of(view: View, tile_bytes: f64) -> Vec<Tile> {
    let step = step_of(view.scale);
    let (_, _, width, height) = view.window.raw();
    let (width, height) = (width / step, height / step);
    let side = (tile_bytes / burst::average::WORKING_BYTES_PER_PIXEL).sqrt() as usize;
    let side = side
        .saturating_sub(2 * REFERENCE_MARGIN.raw())
        .max(LEAST_TILE);
    (0..height)
        .step_by(side)
        .flat_map(|top| (0..width).step_by(side).map(move |left| (left, top)))
        .map(|(left, top)| (left, top, side.min(width - left), side.min(height - top)))
        .collect()
}

/// How many of `frames` are kept at once within `most`, or None where it holds not even one.
fn block_within(most: u64, frames: usize, frame: u64, averaged: u64, sums: u64) -> Option<usize> {
    let room = most.checked_sub(frame + averaged)?;
    if frames <= MOST_KEPT && frames as u64 * frame <= room {
        return Some(frames.max(1));
    }
    let block = room.checked_sub(sums)? / frame.max(1);
    (block > 0).then_some(block.min(MOST_KEPT as u64) as usize)
}

/// `recipe`'s stack averaged over `view` of its reference, its frames judged by `filed` where the
/// stack's noise is already known, keeping no more than `most` bytes under `scratch`.
///
/// Opens every frame again for every tile where `scratch` cannot take them.
pub async fn average(
    paths: &[&str],
    recipe: &Composition,
    view: View,
    filed: Option<NoiseFit>,
    scratch: &Path,
    most: u64,
) -> Result<Averaged, String> {
    if paths.len() < 2 || recipe.sources.len() != paths.len() {
        return Err("the stack's recipe and its frames disagree".into());
    }
    // Each frame is read once for a single tile, which files would only add their writing to.
    let read_once = filed.is_some() && tiles_of(view, DECODED_TILE_BYTES).len() == 1;
    let without = || average_in_blocks(paths, recipe, view, filed, None, DECODED_TILE_BYTES);
    if read_once {
        return Ok(without().await?);
    }
    let disk = Some((scratch, most));
    match average_in_blocks(paths, recipe, view, filed, disk, TILE_BYTES).await {
        Err(Failed::Disk(why)) => {
            trace::warn(&format!("rawshim: merging without scratch files: {why}"));
            Ok(without().await?)
        }
        answered => Ok(answered?),
    }
}

async fn average_in_blocks(
    paths: &[&str],
    recipe: &Composition,
    view: View,
    filed: Option<NoiseFit>,
    disk: Option<(&Path, u64)>,
    tile_bytes: f64,
) -> Result<Averaged, Failed> {
    let gpu = device()?;
    let step = step_of(view.scale);
    let (left, top, width, height) = view.window.raw();
    let (width, height) = (width / step, height / step);
    let mut frames = Frames::of(paths);
    let others: Vec<usize> = others(recipe).collect();
    let tiles = tiles_of(view, tile_bytes);
    let kept = disk.map_or(0, |_| others.len());
    trace::progress::expect(kept + tiles.len() * others.len());

    let (block, mut samples) = match disk {
        None => (
            others.len(),
            Plane::in_memory(width, height, AVERAGED_PIXEL_BYTES),
        ),
        Some((dir, most)) => {
            let block = block_within(
                most,
                others.len(),
                frames.largest_on_disk(recipe)?,
                (width * height * AVERAGED_PIXEL_BYTES) as u64,
                (width * height * SUMS_PIXEL_BYTES) as u64,
            )
            .ok_or_else(|| Failed::Disk(std::io::ErrorKind::StorageFull.into()))?;
            frames.keep(recipe.reference, dir)?;
            (block, Plane::on_disk(dir, width, AVERAGED_PIXEL_BYTES)?)
        }
    };
    let blocks: Vec<&[usize]> = others.chunks(block).collect();
    let mut sums = match disk {
        Some((dir, _)) if blocks.len() > 1 => Some(Plane::on_disk(dir, width, SUMS_PIXEL_BYTES)?),
        _ => None,
    };

    let mut noise = filed;
    for (nth, block) in blocks.iter().enumerate() {
        if let Some((dir, _)) = disk {
            for &at in *block {
                trace::progress::stop_if_cancelled()?;
                frames.keep(at, dir)?;
                trace::progress::advance();
            }
        }
        let fit = match noise {
            Some(fit) => fit,
            None => *noise.insert(noise_between(&frames, recipe).await?),
        };
        let model = noise_at(fit.model(), view.scale);
        for &tile in &tiles {
            let (x, y, wide, tall) = tile;
            let shown = view.showing(Rect::exact(
                left + x * step,
                top + y * step,
                wide * step,
                tall * step,
            ));
            let prior = priors(recipe, shown)?;
            let reference = frames.region(recipe.reference, shown, REFERENCE_MARGIN.raw())?;
            let (shown_x, shown_y, _, _) = shown.window.raw();
            let (from_x, from_y, _, _) = reference.window.raw();
            let (origin_x, origin_y) = reference.origin().raw();
            let window = Rect::exact(
                origin_x + (shown_x - from_x) / step,
                origin_y + (shown_y - from_y) / step,
                wide,
                tall,
            );
            let mut average = Average::new(gpu, reference.read(), window);
            if let (Some(sums), true) = (&sums, nth > 0) {
                average = average.counting_on(gpu, &sums.read::<f32>(tile)?);
            }
            for &at in *block {
                trace::progress::stop_if_cancelled()?;
                let frame = frames.placed(at, shown, prior[at], recipe)?;
                average.add(
                    gpu,
                    frame.read(),
                    gain_of(recipe, at),
                    model,
                    prior_of(recipe, at, step, prior[at]),
                );
                // Reading a frame off disk outruns the device, which would otherwise hold them all.
                gpu.block_until_done();
                trace::progress::advance();
            }
            let unread = || String::from("the device did not answer with the average");
            match &mut sums {
                Some(sums) if nth + 1 < blocks.len() => {
                    sums.write(tile, &average.sums(gpu).await.ok_or_else(unread)?)?;
                }
                _ => {
                    let settled = colour::resident::Resident::empty(gpu, wide, tall);
                    average.settle(gpu, settled.buffer());
                    let settled = settled.into_host().await.ok_or_else(unread)?;
                    samples.write(tile, &settled[..wide * tall * 3])?;
                }
            }
        }
        for &at in *block {
            frames.drop_kept(at);
        }
    }
    let noise = noise.ok_or_else(|| String::from("a stack is more than one frame"))?;
    Ok(Averaged {
        samples,
        view,
        noise,
    })
}

/// `noise`, measured at `Scale::Full`, as frames decoded at `scale` hold it: a window there averages
/// `step` squared times the pixels.
fn noise_at(noise: NoiseModel, scale: Scale) -> NoiseModel {
    let area = (step_of(scale) * step_of(scale)) as f32;
    NoiseModel {
        alpha: noise.alpha / area,
        sigma_sq: noise.sigma_sq / area,
    }
}

fn others(recipe: &Composition) -> impl Iterator<Item = usize> {
    let reference = recipe.reference;
    (0..recipe.sources.len()).filter(move |&at| at != reference)
}

fn middle_of(recipe: &Composition) -> Result<View, String> {
    let source = recipe
        .sources
        .get(recipe.reference)
        .ok_or("the stack names no reference")?;
    let [width, height] = source.size;
    let (across, down) = (
        width.min(MEASURED_OVER.raw()),
        height.min(MEASURED_OVER.raw()),
    );
    Ok(View {
        photograph: Size::exact(width, height),
        window: Rect::exact((width - across) / 2, (height - down) / 2, across, down),
        scale: Scale::Full,
    })
}

/// What carries each frame's light onto the reference's, in the recipe's order.
pub async fn gains_between(paths: &[&str], recipe: &Composition) -> Result<Vec<f64>, String> {
    gains(&Frames::of(paths), recipe)
        .await
        .map_err(String::from)
}

async fn gains(frames: &Frames<'_>, recipe: &Composition) -> Result<Vec<f64>, Failed> {
    let gpu = device()?;
    let view = middle_of(recipe)?;
    let prior = priors(recipe, view)?;
    let reference = frames.region(recipe.reference, view, 0)?;
    let average = Average::new(gpu, reference.read(), reference.whole());
    let mut gains = vec![1.0; frames.paths.len()];
    for at in others(recipe) {
        trace::progress::stop_if_cancelled()?;
        let frame = frames.placed(at, view, prior[at], recipe)?;
        let measured = average
            .gain_against(gpu, frame.read(), prior_of(recipe, at, 1, prior[at]))
            .await;
        gains[at] = measured.unwrap_or(1.0);
    }
    Ok(gains)
}

/// How far apart two frames of a stack of finished pictures are where nothing moved, measured once
/// for the picture so that every tile judges its frames alike.
///
/// The lower quartile of the frames', so neither a shaken frame nor a copy of the reference decides.
async fn noise_between(frames: &Frames<'_>, recipe: &Composition) -> Result<NoiseFit, Failed> {
    let gpu = device()?;
    let view = middle_of(recipe)?;
    let prior = priors(recipe, view)?;
    let reference = frames.region(recipe.reference, view, 0)?;
    let average = Average::new(gpu, reference.read(), reference.whole());
    let mut models = Vec::with_capacity(FRAMES_MEASURED);
    for at in others(recipe).take(FRAMES_MEASURED) {
        trace::progress::stop_if_cancelled()?;
        let frame = frames.placed(at, view, prior[at], recipe)?;
        let model = average
            .noise_against(
                gpu,
                frame.read(),
                gain_of(recipe, at),
                prior_of(recipe, at, 1, prior[at]),
            )
            .await
            .ok_or_else(|| String::from("the frames could not be compared"))?;
        models.push(model);
    }
    let at_grey = |model: &NoiseModel| model.alpha * 0.18 + model.sigma_sq;
    models.sort_by(|a, b| at_grey(a).total_cmp(&at_grey(b)));
    let model = models
        .get(models.len().saturating_sub(1) / 4)
        .ok_or_else(|| String::from("a stack is more than one frame"))?;
    Ok(NoiseFit {
        alpha: model.alpha,
        sigma_sq: model.sigma_sq,
        unified_sigma: model.shadow_noise(),
        dark_ref: [0.0; 4],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// Which frames have been decoded on this thread, in order.
        pub(super) static DECODED: std::cell::RefCell<Vec<usize>> =
            const { std::cell::RefCell::new(Vec::new()) };
    }

    const WIDTH: usize = 700;
    const HEIGHT: usize = 520;
    const FRAMES: usize = 6;

    #[test]
    fn a_block_is_what_the_cap_leaves_room_for() {
        let (frame, averaged, sums) = (100, 200, 500);
        let within = |most, frames| block_within(most, frames, frame, averaged, sums);
        // Every frame at once needs no sums.
        assert_eq!(within(1000, 7), Some(7));
        assert_eq!(within(1000, 8), Some(2));
        assert_eq!(within(1000, 100), Some(2));
        assert_eq!(within(899, 100), None);
        assert_eq!(within(250, 1), None);
        assert_eq!(within(1 << 30, 100), Some(MOST_KEPT));
    }

    /// An 8-bit reference says nothing of how deep the frames with it are.
    #[test]
    fn a_stack_is_allowed_its_deepest_frame() {
        let dir = std::env::temp_dir().join(format!("bb-depths-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("a fixture directory");
        let [jpeg, heic] = [
            ("a.jpg", &b"\xFF\xD8\xFF"[..]),
            ("b.heic", &b"\0\0\0\x18ftyp"[..]),
        ]
        .map(|(name, bytes)| {
            let path = dir.join(name);
            std::fs::write(&path, bytes).expect("a fixture");
            path.to_string_lossy().into_owned()
        });
        let mut recipe = Composition::of_one([10, 10], composition::LensSpec::none());
        recipe.sources = vec![recipe.sources[0].clone(); 2];
        let largest = |paths: &[&str]| Frames::of(paths).largest_on_disk(&recipe);
        assert_eq!(largest(&[&jpeg, &jpeg]), Ok(300));
        assert_eq!(largest(&[&jpeg, &heic]), Ok(600));
        std::fs::remove_dir_all(&dir).expect("the fixtures go");
    }

    fn stack(dir: &Path) -> (Vec<String>, Composition) {
        std::fs::create_dir_all(dir).expect("a fixture directory");
        let mut seed = 5u64;
        let mut random = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 11) as f64 / (1u64 << 53) as f64 - 0.5
        };
        let paths = (0..FRAMES)
            .map(|at| {
                let pixels: Vec<u8> = (0..WIDTH * HEIGHT * 3)
                    .map(|sample| {
                        let (x, y) = (sample / 3 % WIDTH, sample / 3 / WIDTH);
                        let scene = (x as f64 * 0.11).sin() * 30.0 + (y as f64 * 0.07).cos() * 30.0;
                        (120.0 + scene + random() * 20.0) as u8
                    })
                    .collect();
                let path = dir.join(format!("frame{at}.png"));
                let png = formats::png_write::encode_sdr(&pixels, WIDTH, HEIGHT, None);
                std::fs::write(&path, png.expect("a png")).expect("a fixture");
                path.to_string_lossy().into_owned()
            })
            .collect();
        let mut recipe = Composition::of_one([WIDTH, HEIGHT], composition::LensSpec::none());
        recipe.sources = vec![recipe.sources[0].clone(); FRAMES];
        recipe.reference = 1;
        (paths, recipe)
    }

    /// Blocks, one block and no disk at all are the same picture, each frame decoded once wherever a
    /// file could keep it.
    #[test]
    fn a_stack_averages_the_same_however_little_disk_it_has() {
        if gpu::device().is_none() {
            return;
        }
        let root = std::env::temp_dir().join(format!("bb-average-{}", std::process::id()));
        let (paths, recipe) = stack(&root.join("frames"));
        let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
        let scratch = root.join("scratch");
        let view = View::whole(Size::exact(WIDTH, HEIGHT));
        let filed = std::cell::Cell::new(None);
        let averaged = |scratch: &Path, most: u64| {
            DECODED.with_borrow_mut(Vec::clear);
            let disk = Some((scratch, most));
            let blocks = average_in_blocks(&paths, &recipe, view, filed.get(), disk, TILE_BYTES);
            let averaged = pollster::block_on(blocks).expect("an average");
            filed.set(Some(averaged.noise));
            let mut decoded = DECODED.with_borrow_mut(std::mem::take);
            decoded.sort_unstable();
            (cut(&averaged, view), decoded)
        };
        let pixels = (WIDTH * HEIGHT) as u64;
        // Room for the reference, the average, the sums and 2 frames, a PNG allowed 6 bytes a pixel.
        let two_at_a_time = pixels * (6 + 6 + 16 + 2 * 6);

        let (whole, once) = averaged(&scratch, MOST_DISK_BYTES);
        assert_eq!(once, (0..FRAMES).collect::<Vec<_>>());
        let (blocks, once) = averaged(&scratch, two_at_a_time);
        assert!(whole == blocks, "blocks of 2 frames are another picture");
        assert_eq!(once, (0..FRAMES).collect::<Vec<_>>());
        assert_eq!(std::fs::read_dir(&scratch).expect("scratch").count(), 0);

        let blocked = root.join("frames").join("frame0.png");
        for (scratch, most) in [(&scratch, pixels), (&blocked, MOST_DISK_BYTES)] {
            let without = average(&paths, &recipe, view, None, scratch, most);
            let without = pollster::block_on(without).expect("an average");
            let without = cut(&without, view);
            assert!(whole == without, "without the disk it is another picture");
        }
        std::fs::remove_dir_all(&root).expect("the fixtures go");
    }

    fn cut(averaged: &Averaged, view: View) -> Vec<u16> {
        let frame = averaged.tile(view).expect("a window of the average");
        let crate::frame::Pixels::Resident(resident) = frame.pixels else {
            panic!("a frame on the device")
        };
        let samples = pollster::block_on(resident.into_host()).expect("a readback");
        samples[..frame.width * frame.height * 3].to_vec()
    }

    #[test]
    fn a_stack_averaged_in_many_tiles_lands_where_one_does() {
        if gpu::device().is_none() {
            return;
        }
        let root = std::env::temp_dir().join(format!("bb-tiles-{}", std::process::id()));
        let (paths, recipe) = stack(&root.join("frames"));
        let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
        let scratch = root.join("scratch");
        let two_at_a_time = (WIDTH * HEIGHT) as u64 * (6 + 6 + 16 + 2 * 6);
        for scale in [Scale::Full, Scale::Half] {
            let view = |window| View {
                photograph: Size::exact(WIDTH, HEIGHT),
                window,
                scale,
            };
            let over = view(Rect::exact(24, 10, 660, 500));
            let averaged = |tile_bytes: f64| {
                let disk = Some((scratch.as_path(), two_at_a_time));
                pollster::block_on(average_in_blocks(
                    &paths, &recipe, over, None, disk, tile_bytes,
                ))
                .expect("an average")
            };
            let (one, many) = (averaged(TILE_BYTES), averaged(0.0));
            assert_eq!(tiles_of(over, TILE_BYTES).len(), 1);
            assert!(tiles_of(over, 0.0).len() > 1);
            for window in [over, view(Rect::exact(224, 130, 300, 260))] {
                let (one, many) = (cut(&one, window), cut(&many, window));
                // Each tile is aligned by itself, so not exact. A tile 1 pixel off is over 80 codes.
                let apart: f64 = one
                    .iter()
                    .zip(&many)
                    .map(|(a, b)| f64::from(a.abs_diff(*b)))
                    .sum();
                let apart = apart / one.len() as f64;
                assert!(apart < 5.0, "{apart} codes apart at {scale:?}");
            }
        }
        std::fs::remove_dir_all(&root).expect("the fixtures go");
    }
}
