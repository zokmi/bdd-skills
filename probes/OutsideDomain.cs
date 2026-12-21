/// <summary>只交給驗證器的反向案例，兩次呼叫都必須無法滿足前置條件。</summary>
public static class OutsideDomain
{
    /// <summary>原排程長度為零，另一段有效。</summary>
    // pdd_refute: zero_length_old
    public static bool EmptyOld()
    {
        return Schedule.HasConflict(570, 570, 540, 600, true);
    }

    /// <summary>新排程長度為零，另一段有效。</summary>
    // pdd_refute: zero_length_new
    public static bool EmptyNew()
    {
        return Schedule.HasConflict(540, 600, 570, 570, true);
    }
}
