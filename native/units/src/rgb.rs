// Interleaved 8-bit RGB, owned and borrowed.
//
// Plain buffers, named for what they are rather than for what produced them.

/// Interleaved 8-bit RGB, owned. What an operation produces.
#[derive(Clone)]
pub struct Rgb {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

impl Rgb {
    pub fn as_ref(&self) -> RgbRef<'_> {
        RgbRef {
            width: self.width,
            height: self.height,
            data: &self.data,
        }
    }
}

/// Interleaved 8-bit RGB, borrowed. What an operation reads.
///
/// Every entry point takes one of these rather than `&Rgb`, so pixels held by something
/// else can be operated on where they lie.
#[derive(Clone, Copy)]
pub struct RgbRef<'a> {
    pub width: usize,
    pub height: usize,
    pub data: &'a [u8],
}
