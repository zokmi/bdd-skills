using PalLang;

/// <summary>在同一時間軸上比較兩個有效的半開時段，端點以整數分鐘表示。</summary>
public static class Schedule
{
    /// <summary>同場地且時段有共同分鐘時回傳 true。呼叫端須確認起點早於終點。</summary>
    [Requires("a < b && c < d")]
    // 同場地且兩區間沒有一個在另一個開始前或開始時結束，才構成衝突。
    [Ensures("Result == (same && !(b <= c || d <= a))")]
    public static bool HasConflict(int a, int b, int c, int d, bool same)
    {
        // 兩段都不可為零長度。要求驗證器從契約推出此性質，不作為執行期輸入檢查。
        Pal.Assert(a != b);
        Pal.Assert(c != d);
        return same && a < d && c < b;
    }
}
