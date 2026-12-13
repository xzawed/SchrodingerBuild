using System.Net;
using System.Text;

namespace M3b.Serve;

// Answers every request with the marker; dotnet watch applies a change to Marker.Value() while this runs.
static class Program
{
    static void Main()
    {
        using var listener = new HttpListener();
        listener.Prefixes.Add("http://127.0.0.1:8772/");
        listener.Start();
        while (true)
        {
            var context = listener.GetContext();
            var response = context.Response;
            try
            {
                var body = Encoding.UTF8.GetBytes(Marker.Value() + "\n");
                response.ContentType = "text/plain";
                response.ContentLength64 = body.Length;
                response.OutputStream.Write(body);
                response.Close();
            }
            catch (Exception e) when (e is HttpListenerException or ObjectDisposedException or IOException)
            {
                response.Abort();
            }
        }
    }
}
