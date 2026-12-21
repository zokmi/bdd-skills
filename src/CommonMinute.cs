using PalLang;

/// <summary>由排程契約驗證共同分鐘的雙向條件，與受測函式一起編譯及驗證。</summary>
public static class CommonMinute
{
    /// <summary>衝突時給出共同分鐘，任意共同分鐘也必須使同場地排程衝突。</summary>
    [Requires("a < b && c < d")]
    public static void Check(int a, int b, int c, int d, bool same, int t)
    {
        bool conflict = Schedule.HasConflict(a, b, c, d, same);
        int witness = a < c ? c : a;
        Pal.Assert(!conflict || (same && a <= witness && witness < b && c <= witness && witness < d));
        bool common = a <= t && t < b && c <= t && t < d;
        Pal.Assert(!(same && common) || conflict);
    }
}
