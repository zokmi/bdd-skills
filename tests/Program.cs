using System;
using System.Linq;

// 以共同分鐘為獨立判準，避免直接複製排程的比較式。
int cases = 0, differences = 0;
foreach (bool same in new[] { true, false })
for (int a = 0; a < 5; a++)
for (int b = a + 1; b <= 5; b++)
for (int c = 0; c < 5; c++)
for (int d = c + 1; d <= 5; d++)
{
    bool expected = same && Enumerable.Range(a, b - a).Intersect(Enumerable.Range(c, d - c)).Any();
    bool actual = Schedule.HasConflict(a, b, c, d, same);
    cases++;
    if (actual != expected) differences++;
}

var rows = new (string Name, int Start, int End, bool Same, bool Expected)[]
{
    ("SC-01-partial", 570, 630, true, true),
    ("SC-01-encloses", 510, 630, true, true),
    ("SC-02-touch", 600, 660, true, false),
    ("SC-02-other", 540, 600, false, false)
};
int misses = 0;
foreach (var row in rows)
{
    bool actual = Schedule.HasConflict(540, 600, row.Start, row.End, row.Same);
    Console.WriteLine($"{row.Name} expected={row.Expected} actual={actual}");
    if (actual != row.Expected) misses++;
}
Console.WriteLine($"cases={cases} differences={differences} rowErrors={misses}");
return cases == 450 && differences == 0 && misses == 0 ? 0 : 1;
