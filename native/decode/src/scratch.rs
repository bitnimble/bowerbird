//! Pixels a merge keeps out of memory, read back a rectangle at a time.

use bytemuck::Pod;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

/// `left`, `top`, `width` and `height` in a plane's own pixels.
pub(crate) type Tile = (usize, usize, usize, usize);

pub(crate) struct Plane {
    store: Store,
    width: usize,
    pixel_bytes: usize,
}

enum Store {
    Disk(File),
    Memory(Vec<u8>),
}

impl Plane {
    /// In a file under `dir` that goes when this does, or when the process dies holding it.
    pub(crate) fn on_disk(dir: &Path, width: usize, pixel_bytes: usize) -> io::Result<Plane> {
        Ok(Plane {
            store: Store::Disk(unnamed(dir)?),
            width,
            pixel_bytes,
        })
    }

    pub(crate) fn in_memory(width: usize, height: usize, pixel_bytes: usize) -> Plane {
        Plane {
            store: Store::Memory(vec![0; width * height * pixel_bytes]),
            width,
            pixel_bytes,
        }
    }

    pub(crate) fn pixel_bytes(&self) -> usize {
        self.pixel_bytes
    }

    pub(crate) fn write<T: Pod>(&mut self, tile: Tile, samples: &[T]) -> io::Result<()> {
        let bytes: &[u8] = bytemuck::cast_slice(samples);
        let (run, starts) = self.runs(tile);
        for (at, row) in starts.zip(bytes.chunks_exact(run)) {
            match &mut self.store {
                Store::Disk(file) => {
                    file.seek(SeekFrom::Start(at as u64))?;
                    file.write_all(row)?;
                }
                Store::Memory(held) => held[at..at + run].copy_from_slice(row),
            }
        }
        Ok(())
    }

    pub(crate) fn read<T: Pod>(&self, tile: Tile) -> io::Result<Vec<T>> {
        let (_, _, width, height) = tile;
        let mut out =
            vec![T::zeroed(); width * height * self.pixel_bytes / std::mem::size_of::<T>()];
        let (run, starts) = self.runs(tile);
        for (at, row) in starts.zip(bytemuck::cast_slice_mut(&mut out).chunks_exact_mut(run)) {
            match &self.store {
                Store::Disk(file) => {
                    let mut file = file;
                    file.seek(SeekFrom::Start(at as u64))?;
                    file.read_exact(row)?;
                }
                Store::Memory(held) => row.copy_from_slice(&held[at..at + run]),
            }
        }
        Ok(out)
    }

    /// How long each run of `tile` is, and where each starts: a row, or the lot where its rows meet.
    fn runs(
        &self,
        (left, top, width, height): Tile,
    ) -> (usize, impl Iterator<Item = usize> + use<>) {
        let (stride, across) = (self.width * self.pixel_bytes, width * self.pixel_bytes);
        let (run, count) = match width == self.width {
            true => (across * height, 1),
            false => (across, height),
        };
        let first = top * stride + left * self.pixel_bytes;
        (run.max(1), (0..count).map(move |row| first + row * stride))
    }
}

fn unnamed(dir: &Path) -> io::Result<File> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    std::fs::create_dir_all(dir)?;
    let at = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let path = dir.join(format!(".merge-{}-{at}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
        options.custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
    }
    let file = options.open(&path)?;
    #[cfg(not(windows))]
    std::fs::remove_file(&path)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tile_reads_back_as_it_was_written_and_leaves_no_file() {
        let dir = std::env::temp_dir().join(format!("bb-scratch-{}", std::process::id()));
        for mut plane in [
            Plane::on_disk(&dir, 7, 6).expect("a scratch file"),
            Plane::in_memory(7, 5, 6),
        ] {
            let whole: Vec<u16> = (0..7 * 5 * 3).collect();
            plane.write((0, 0, 7, 5), &whole).expect("a write");
            plane
                .write((2, 1, 3, 2), &[900u16; 3 * 2 * 3])
                .expect("a write");
            let read: Vec<u16> = plane.read((1, 1, 5, 3)).expect("a read");
            let want: Vec<u16> = (1..4)
                .flat_map(|y| (1..6).map(move |x| (x, y)))
                .flat_map(|(x, y)| {
                    (0..3).map(move |c| match (2..5).contains(&x) && y < 3 {
                        true => 900,
                        false => (y * 7 + x) * 3 + c,
                    })
                })
                .collect();
            assert_eq!(read, want);
        }
        assert_eq!(std::fs::read_dir(&dir).expect("the directory").count(), 0);
        std::fs::remove_dir(&dir).expect("an empty directory");
    }
}
