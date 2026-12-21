using PalLang;

public static class AreaDomain
{
    /// <summary>任意整數座標皆可判斷，任何一軸反向或相等都必須拒絕。</summary>
    public static void Check(int x, int y, int right, int bottom)
    {
        bool area = MaskRectangles.HasArea(x, y, right, bottom);
        Pal.Assert(area == !(right <= x || bottom <= y));
    }
}
