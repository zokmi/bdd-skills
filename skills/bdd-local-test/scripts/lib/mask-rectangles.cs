using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

internal static class MaskRectangles
{
    public sealed class Rule
    {
        public int[] rect { get; set; }
        public string color { get; set; }
    }

    public sealed class Job
    {
        public string input { get; set; }
        public string output { get; set; }
        public int[] rules { get; set; }
    }

    public sealed class Batch
    {
        public Rule[] rules { get; set; }
        public Job[] jobs { get; set; }
    }

    private static ImageFormat Format(string file)
    {
        switch (Path.GetExtension(file).ToLowerInvariant())
        {
            case ".jpg": case ".jpeg": return ImageFormat.Jpeg;
            case ".gif": return ImageFormat.Gif;
            case ".bmp": return ImageFormat.Bmp;
            case ".png": return ImageFormat.Png;
            default: throw new InvalidDataException("Unsupported rectangle masking format: " + Path.GetExtension(file));
        }
    }

    /// <summary>判斷裁切後的半開矩形是否至少覆蓋一個像素。</summary>
    public static bool HasArea(int x, int y, int right, int bottom)
    {
        return x < right && y < bottom;
    }

    private static void Render(Job job, Rule[] rules)
    {
        ImageFormat format = Format(job.input);
        using (var original = Image.FromFile(job.input))
        {
            foreach (Guid dimension in original.FrameDimensionsList)
                if (original.GetFrameCount(new FrameDimension(dimension)) > 1)
                    throw new InvalidDataException("Multi-frame images must be masked before capture: " + job.input);
            using (var canvas = new Bitmap(original.Width, original.Height, PixelFormat.Format32bppArgb))
            {
                using (var graphics = Graphics.FromImage(canvas))
                {
                    graphics.CompositingMode = CompositingMode.SourceCopy;
                    graphics.DrawImageUnscaled(original, 0, 0);
                    foreach (int index in job.rules)
                    {
                        Rule rule = rules[index];
                        int x = Math.Max(0, rule.rect[0]), y = Math.Max(0, rule.rect[1]);
                        int right = Math.Min(canvas.Width, rule.rect[2]), bottom = Math.Min(canvas.Height, rule.rect[3]);
                        if (!HasArea(x, y, right, bottom)) throw new InvalidDataException(
                            "Mask rectangle covers no pixels after clipping: " +
                            (x >= right ? (y >= bottom ? "width and height" : "width") : "height"));
                        Color color = ColorTranslator.FromHtml(rule.color);
                        if (color.A != 255) throw new InvalidDataException("Rectangle masks require an opaque color.");
                        using (var brush = new SolidBrush(color))
                            graphics.FillRectangle(brush, x, y, right - x, bottom - y);
                    }
                }
                using (var output = new FileStream(job.output, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    canvas.Save(output, format);
            }
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            var serializer = new JavaScriptSerializer { MaxJsonLength = Int32.MaxValue };
            Batch batch = serializer.Deserialize<Batch>(File.ReadAllText(args[0], Encoding.UTF8));
            foreach (Job job in batch.jobs) Render(job, batch.rules);
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 1; }
    }
}
