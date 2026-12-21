using PalLang;

public static class MaskRectangles
{
    /// <summary>只判定裁切後的兩個維度是否均有像素。</summary>
    [Ensures("Result == (x < right && y < bottom)")]
    public static bool HasArea(int x, int y, int right, int bottom)
    {
        return right > x && bottom > y;
    }
}
