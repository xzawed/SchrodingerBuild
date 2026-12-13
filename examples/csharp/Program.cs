using System.Net;
using System.Text;

// GET / answers csharp:<marker>; the marker is canary.txt, which the build publishes next to the program.
var marker = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "canary.txt")).Trim();
var body = Encoding.UTF8.GetBytes($"csharp:{marker}");

using var listener = new HttpListener();
listener.Prefixes.Add("http://+:8087/");
listener.Start();
// SIGTERM: the runtime's default handling stops it.
while (true)
{
    var context = listener.GetContext();
    var response = context.Response;
    try
    {
        if (context.Request.HttpMethod == "GET" && context.Request.RawUrl == "/")
        {
            response.ContentType = "text/plain";
            response.ContentLength64 = body.Length;
            response.OutputStream.Write(body);
        }
        else
        {
            response.StatusCode = 404;
        }
        response.Close();
    }
    catch (Exception e) when (e is HttpListenerException or ObjectDisposedException or IOException)
    {
        // The client went away, or the listener answered the request itself (a body without a length gets 411).
        // One request must not stop the server.
        response.Abort();
    }
}
