using PalLang;

/// <summary>以固定答案檢查契約是否足以推出排程反例的預期結果。</summary>
public static class ScheduleSpots
{
    /// <summary>部分交疊、完整包含、相接及跨場地各驗一次。</summary>
    // pdd_spot: SC-01 and SC-02
    public static void Examples()
    {
        bool partialOverlap = Schedule.HasConflict(540, 600, 570, 630, true);
        Pal.Assert(partialOverlap);
        bool contains = Schedule.HasConflict(540, 600, 510, 630, true);
        Pal.Assert(contains);
        bool touches = Schedule.HasConflict(540, 600, 600, 660, true);
        Pal.Assert(!touches);
        bool other = Schedule.HasConflict(540, 600, 540, 600, false);
        Pal.Assert(!other);
    }
}
