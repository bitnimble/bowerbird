#![cfg(feature = "renditions")]

use rawshim::job::Job;
use units::px::Rect;

fn job(path: &str) -> Job {
    serde_json::from_value(serde_json::json!({
        "rawFilePath": path,
        "cameraMatch": "lensAndColour",
        "sharpen": 0.5,
        "defringe": 1.0,
        "grade": { "referenceWhiteNits": 203.0, "whiteQuantile": 0.99 },
        "targets": []
    }))
    .expect("a prepare job")
}

fn check_window(job: &mut Job, level: u32, shape: (usize, usize)) {
    let whole =
        rawshim::picture::prepared(job, level, None, &[]).expect("the whole picture prepares");
    job.photo_analysis = whole.header.photo_analysis.clone();
    let window = rawshim::picture::prepared(job, level, Some(Rect::exact(3, 5, 31, 17)), &[])
        .expect("a single-photo window prepares");
    assert_eq!((whole.header.width, whole.header.height), shape);
    assert_eq!((window.header.width, window.header.height), (31, 17));
    assert_eq!(window.samples.len(), 31 * 17 * 3);
    let placed = window
        .header
        .window
        .as_ref()
        .expect("the window names its place");
    assert_eq!(placed.canvas, shape);
    assert_eq!(placed.origin, (3, 5));
    assert_eq!(window.header.picture, whole.header.picture);
    assert_eq!(window.header.level, level);
    assert_eq!(window.header.finest, level == 0);
    assert_eq!(window.header.white, whole.header.white);
    assert_eq!(window.header.peak, whole.header.peak);
    assert_eq!(window.header.matched, whole.header.matched);
    assert_eq!(window.header.as_shot, whole.header.as_shot);
    for (row, actual) in window.samples.chunks_exact(31 * 3).enumerate() {
        let start = ((row + 5) * shape.0 + 3) * 3;
        assert_eq!(
            actual,
            &whole.samples[start..start + 31 * 3],
            "window row {row}"
        );
    }
}

#[test]
fn single_photo_windows_match_whole_levels() {
    for (width, height, half_height) in [(323, 215, 106), (323, 214, 106), (322, 215, 108)] {
        check_photo(width, height, half_height);
    }
}

fn check_photo(width: usize, height: usize, half_height: usize) {
    let path = std::env::temp_dir().join(format!(
        "bowerbird-picture-window-{}.png",
        std::process::id()
    ));
    let pixels: Vec<u8> = (0..width * height)
        .flat_map(|at| {
            let x = at % width;
            let y = at / width;
            [
                (x * 255 / width) as u8,
                (y * 255 / height) as u8,
                if x > width / 2 { 240 } else { 20 },
            ]
        })
        .collect();
    let mut encoder = png::Encoder::new(
        std::fs::File::create(&path).expect("fixture file"),
        width as u32,
        height as u32,
    );
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .expect("PNG header")
        .write_image_data(&pixels)
        .expect("PNG pixels");
    let mut job = job(path.to_str().expect("fixture path"));
    for (level, shape) in [(0, (322, 214)), (1, (160, half_height)), (2, (80, 52))] {
        check_window(&mut job, level, shape);
    }
    std::fs::remove_file(path).expect("fixture removed");
}

/// A JPEG in the editor or a rendition, and a rendition in the print mockup: graded neutral, each
/// shows the light it was encoded with.
#[test]
fn a_finished_picture_grades_neutral_to_itself() {
    let (width, height) = (64usize, 48usize);
    // Dim and coloured, which a quantile would lift to reference white.
    let pixels: Vec<u8> = (0..width * height)
        .flat_map(|at| {
            let level = (at % 90) as u8;
            [level + 20, level / 2 + 40, 110 - level]
        })
        .collect();
    let mut file = Vec::new();
    let mut encoder = png::Encoder::new(&mut file, width as u32, height as u32);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .expect("PNG header")
        .write_image_data(&pixels)
        .expect("PNG pixels");

    let open = |analysis: Option<Vec<u8>>| {
        let request: rawshim::edit::EditRequest = serde_json::from_value(serde_json::json!({
            "longEdge": 0,
            "grade": { "referenceWhiteNits": 203.0, "whiteQuantile": 0.99 },
            "defringe": 0.0,
            "photoAnalysis": analysis,
        }))
        .expect("an open request");
        rawshim::edit::prepare_bytes(&file, &request, 0.0).expect("the picture opens")
    };
    let opened = open(None);
    assert!(
        !opened.header.mosaic,
        "a finished picture has nothing to denoise"
    );

    // Catalogues hold levels whose white is a quantile of the picture.
    let filed = opened
        .header
        .photo_analysis
        .as_deref()
        .expect("levels to file");
    let mut filed = fit::photo_analysis::decode(filed).expect("the analysis reads back");
    let levels = &mut filed
        .from_render
        .levels
        .as_mut()
        .expect("the levels")
        .levels;
    levels.white = units::light::Light::measured(levels.white.raw() / 4.0);
    let filed = fit::photo_analysis::encode(&filed);
    let reopened = open(Some(filed.clone()));

    for analysis in [None, Some(filed)] {
        let request: rawshim::tile::TileRequest = serde_json::from_value(serde_json::json!({
            "tile": [0, 0, 32, 32],
            "frame": [width, height],
            "grade": { "referenceWhiteNits": 203.0, "whiteQuantile": 0.99 },
            "strengths": { "sharpen": 0.0, "defringe": 0.0 },
            "photoAnalysis": analysis,
        }))
        .expect("a tile request");
        let tile = rawshim::tile::prepared(rawshim::tile::Source::Bytes(&file), &request)
            .expect("a tile prepares");
        assert_eq!(tile.levels.white.raw(), colour::transfer::FULL_SCALE);
    }

    let path = std::env::temp_dir().join(format!(
        "bowerbird-finished-white-{}.png",
        std::process::id()
    ));
    std::fs::write(&path, &file).expect("fixture file");
    let mut job = job(path.to_str().expect("fixture path"));
    job.sharpen = 0.0;
    job.defringe = 0.0;
    let rendered = rawshim::picture::prepared(&job, 0, None, &[]);
    std::fs::remove_file(path).expect("fixture removed");
    let rendered = rendered.expect("the rendition's frame prepares");

    let shown = |prepared: &rawshim::edit::Prepared| -> Vec<u8> {
        let gpu = gpu::device().expect("an adapter");
        let header = &prepared.header;
        let grade = render::grade::Grade {
            output: render::grade::Output::Srgb,
            ..render::grade::Grade::new(
                header.width,
                header.height,
                colour::tone::Levels {
                    white: header.white,
                    peak: header.peak,
                    floor: header.floor,
                },
                header.grade.reference_white_nits,
                units::light::Light::at_diffuse_white(header.grade.reference_white_nits),
            )
        };
        render::grade::device(gpu)
            .upload(
                &prepared.samples,
                &grade,
                &render::grade::device(gpu).scene_peak(),
            )
            .encode_bytes(&grade)
    };
    let worst = |got: &[u8]| -> u8 {
        assert_eq!(got.len(), pixels.len());
        got.iter()
            .zip(&pixels)
            .map(|(got, want)| got.abs_diff(*want))
            .max()
            .unwrap_or(0)
    };
    for (how, prepared) in [
        ("opened", &opened),
        ("opened with a quantile's white on file", &reopened),
        ("rendered", &rendered),
    ] {
        let off = worst(&shown(prepared));
        assert!(off <= 2, "{how}, it is {off} codes from its file");
    }
}

#[cfg(feature = "fixtures")]
#[test]
fn raw_photo_windows_keep_whole_photo_calibration() {
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/fixtures/DSC02981.ARW");
    let mut job = job(path.to_str().expect("fixture path"));
    let opened = rawshim::picture::prepared(&job, 2, None, &[]).expect("RAW prepares");
    assert!(opened.header.matched, "RAW carries its camera colour match");
    assert!(
        opened.header.mosaic,
        "so a client prepared for keeps its Detail and Dust panels"
    );
    job.photo_analysis = opened.header.photo_analysis;
    let picture = opened.header.picture.expect("whole photograph dimensions");
    let shape = rawshim::composite_job::level_shape(&[picture.0, picture.1], 1);
    check_window(&mut job, 1, shape);
}
