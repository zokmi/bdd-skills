using PalLang;

public static class AreaSpots
{
    /// <summary>獨立核對單像素、兩軸分別為零和反向區間。</summary>
    // pdd_spot: MASK-AREA
    public static void Examples()
    {
        bool one = MaskRectangles.HasArea(2, 3, 3, 4);
        Pal.Assert(one);
        bool narrow = MaskRectangles.HasArea(2, 3, 2, 4);
        Pal.Assert(!narrow);
        bool flat = MaskRectangles.HasArea(2, 3, 3, 3);
        Pal.Assert(!flat);
        bool reversed = MaskRectangles.HasArea(2, 3, 1, 2);
        Pal.Assert(!reversed);
    }
}
