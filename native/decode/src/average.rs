//! A window of a stack of finished pictures, averaged where `raw::decode_merged_tile` merges mosaics.

use crate::rendered::Held;
use crate::view::{Scale, View};
use burst::Taken;
use burst::average::{Average, REFERENCE_MARGIN, frame_margin};
use composition::Composition;
use denoise::galosh::{NoiseFit, NoiseModel};
use units::px::{At, Photograph, Rect, Sensor, Size, Span};

/// The side of the middle of the picture its frames are compared over.
const MEASURED_OVER: Span<Photograph> = Span::exact(2048);

/// A rectangle of one picture, decoded, and where it starts in the pixels it was decoded to.
struct Region {
    frame: crate::frame::Frame,
    window: Rect<Photograph>,
    step: usize,
}

impl Region {
    /// `view`'s window of the picture at `path` with `margin` of its decoded pixels around it, where
    /// the picture has them.
    fn around(path: &str, view: View, margin: usize) -> Option<Region> {
        let held = held_at(path)?;
        let step = step_of(view.scale);
        let (photo_w, photo_h) = held.size().raw();
        let (x, y, width, height) = view.window.raw();
        // A whole number of decoded pixels before the window, so its own land on the region's grid.
        let before = |at: usize| margin.min(at / step) * step;
        let (left, top) = (x - before(x), y - before(y));
        let right = (x + width + margin * step).min(photo_w);
        let bottom = (y + height + margin * step).min(photo_h);
        let window = Rect::exact(left, top, right - left, bottom - top);
        Some(Region {
            frame: held.window(window, view.scale)?,
            window,
            step,
        })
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

    fn resident(&self) -> Option<&colour::resident::Resident> {
        match &self.frame.pixels {
            crate::frame::Pixels::Resident(resident) => Some(resident),
            _ => None,
        }
    }

    fn read(&self) -> Option<burst::average::Frame<'_>> {
        let resident = self.resident()?;
        Some(burst::average::Frame {
            samples: resident.buffer(),
            width: resident.width,
            height: resident.height,
            origin: self.origin(),
        })
    }
}

// ponytail: every tile of the picture opens every frame whole. Hold the frames across a render if a
// merge of large pictures reads as slow.
fn held_at(path: &str) -> Option<Held> {
    crate::rendered::hold(&std::fs::read(path).ok()?).ok()
}

fn step_of(scale: Scale) -> usize {
    match scale {
        Scale::Full => 1,
        Scale::Half => 2,
    }
}

/// `at` among the stack's frames, opened where the recipe puts what `view` shows.
fn placed(
    paths: &[&str],
    view: View,
    prior: burst::Offset,
    recipe: &Composition,
    at: usize,
) -> Option<Region> {
    let spread = crate::raw::prior_spread(recipe, at, view, Taken::Placed, prior);
    Region::around(
        paths[at],
        crate::raw::placed_at(view, prior),
        frame_margin().raw() + spread.div_ceil(step_of(view.scale)),
    )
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

/// `view` of the stack's reference with every other frame averaged onto it.
pub(crate) fn decode_averaged_tile(
    paths: &[&str],
    view: View,
    noise: NoiseModel,
    prior: &[burst::Offset],
    recipe: &Composition,
) -> Option<crate::frame::Frame> {
    if paths.len() < 2 || prior.len() != paths.len() || recipe.sources.len() != paths.len() {
        return None;
    }
    let gpu = gpu::device()?;
    let noise = noise_at(noise, view.scale);
    let reference = Region::around(paths[recipe.reference], view, REFERENCE_MARGIN.raw())?;
    let step = reference.step;
    let (left, top, _, _) = reference.window.raw();
    let (x, y, width, height) = view.window.raw();
    let (origin_x, origin_y) = reference.origin().raw();
    let window = Rect::exact(
        origin_x + (x - left) / step,
        origin_y + (y - top) / step,
        width / step,
        height / step,
    );
    let average = Average::new(gpu, reference.read()?, window);
    for at in others(recipe) {
        let frame = placed(paths, view, prior[at], recipe, at)?;
        average.add(
            gpu,
            frame.read()?,
            gain_of(recipe, at),
            noise,
            prior_of(recipe, at, step, prior[at]),
        );
        gpu.settle();
    }
    let averaged = colour::resident::Resident::empty(gpu, width / step, height / step);
    average.settle(gpu, averaged.buffer());
    drop(average);
    Some(crate::frame::Frame {
        width: averaged.width,
        height: averaged.height,
        pixels: crate::frame::Pixels::Resident(averaged),
        ..reference.frame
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

fn middle_of(recipe: &Composition) -> Option<View> {
    let [width, height] = recipe.sources.get(recipe.reference)?.size;
    let (across, down) = (
        width.min(MEASURED_OVER.raw()),
        height.min(MEASURED_OVER.raw()),
    );
    Some(View {
        photograph: Size::exact(width, height),
        window: Rect::exact((width - across) / 2, (height - down) / 2, across, down),
        scale: Scale::Full,
    })
}

/// What carries each frame's light onto the reference's, in the recipe's order.
pub async fn gains_between(paths: &[&str], recipe: &Composition) -> Option<Vec<f64>> {
    let gpu = gpu::device()?;
    let view = middle_of(recipe)?;
    let prior = burst::prior(recipe, view.window, Taken::Placed)?;
    let reference = Region::around(paths[recipe.reference], view, 0)?;
    let average = Average::new(gpu, reference.read()?, reference.whole());
    let mut gains = vec![1.0; paths.len()];
    for at in others(recipe) {
        let frame = placed(paths, view, prior[at], recipe, at)?;
        let measured = average
            .gain_against(gpu, frame.read()?, prior_of(recipe, at, 1, prior[at]))
            .await;
        gains[at] = measured.unwrap_or(1.0);
        gpu.settle();
    }
    Some(gains)
}

/// How far apart two frames of a stack of finished pictures are where nothing moved, measured once
/// for the picture so that every tile judges its frames alike.
///
/// The lower quartile of the frames', so neither a shaken frame nor a copy of the reference decides.
pub async fn noise_between(paths: &[&str], recipe: &Composition) -> Option<NoiseFit> {
    let gpu = gpu::device()?;
    let view = middle_of(recipe)?;
    let prior = burst::prior(recipe, view.window, Taken::Placed)?;
    let reference = Region::around(paths[recipe.reference], view, 0)?;
    let average = Average::new(gpu, reference.read()?, reference.whole());
    let mut models = Vec::with_capacity(paths.len());
    for at in others(recipe) {
        let frame = placed(paths, view, prior[at], recipe, at)?;
        let model = average
            .noise_against(
                gpu,
                frame.read()?,
                gain_of(recipe, at),
                prior_of(recipe, at, 1, prior[at]),
            )
            .await?;
        models.push(model);
        gpu.settle();
    }
    let at_grey = |model: &NoiseModel| model.alpha * 0.18 + model.sigma_sq;
    models.sort_by(|a, b| at_grey(a).total_cmp(&at_grey(b)));
    let model = models.get(models.len().saturating_sub(1) / 4)?;
    Some(NoiseFit {
        alpha: model.alpha,
        sigma_sq: model.sigma_sq,
        unified_sigma: model.shadow_noise(),
        dark_ref: [0.0; 4],
    })
}
