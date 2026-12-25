// An `align::Field` read between its tile centres.
module field;

import px;

/// Where a field's tiles sit, in the pixels both frames were aligned in.
public struct FieldGrid {
    public int left;
    public int top;
    public uint width;
    public uint height;
    public uint tile;
}

/// Where a frame sees what the reference sees at `(x, y)`.
public float2 displaced(StructuredBuffer<float> field, FieldGrid grid, float x, float y)
{
    let tile_size = float(measured<Sensor>(grid.tile).n);
    let gx = (x - float(grid.left)) / tile_size - 0.5;
    let gy = (y - float(grid.top)) / tile_size - 0.5;
    let ix = int(floor(gx));
    let iy = int(floor(gy));
    let fx = gx - float(ix);
    let fy = gy - float(iy);
    let x0 = clamp(ix, 0, int(grid.width) - 1);
    let x1 = clamp(ix + 1, 0, int(grid.width) - 1);
    let y0 = clamp(iy, 0, int(grid.height) - 1);
    let y1 = clamp(iy + 1, 0, int(grid.height) - 1);
    let a = (y0 * int(grid.width) + x0) * 4;
    let b = (y0 * int(grid.width) + x1) * 4;
    let c = (y1 * int(grid.width) + x0) * 4;
    let d = (y1 * int(grid.width) + x1) * 4;
    let top = lerp(float2(field[a], field[a + 1]), float2(field[b], field[b + 1]), fx);
    let bottom = lerp(float2(field[c], field[c + 1]), float2(field[d], field[d + 1]), fx);
    return lerp(top, bottom, fy);
}
