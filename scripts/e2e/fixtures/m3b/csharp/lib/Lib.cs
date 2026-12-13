namespace M3b.Lib;

public static class Resources
{
    public static int Count() => typeof(Resources).Assembly.GetManifestResourceNames().Length;
}
