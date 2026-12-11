package app.meow.viewer;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

/** The browser handoff is a fixed navigation hint, never an OAuth credential. */
final class LoginCallback {
    static final String RETURN = "veyralogin://return/complete";
    private static final String APP = "intent://return/complete#Intent;scheme=veyralogin;package=app.meow.viewer;end";
    private static final String PAGE = "<!doctype html><html lang=zh-CN><meta charset=utf-8>"
            + "<meta name=viewport content='width=device-width,initial-scale=1'>"
            + "<meta http-equiv=refresh content='0;url=" + APP + "'><title>返回凌汐</title>"
            + "<h1>请返回凌汐查看登录结果</h1><p><a href='" + RETURN + "'>点击返回凌汐应用</a></p>"
            + "<p>若浏览器没有打开应用，请从最近任务或桌面打开凌汐。</p></html>";

    static String await(ServerSocket socket, String state, long timeoutMs) throws IOException {
        long end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        while (true) {
            socket.setSoTimeout(remaining(end));
            String code = null;
            boolean denied = false;
            try (Socket client = socket.accept()) {
                long readEnd = Math.min(end, System.nanoTime() + TimeUnit.SECONDS.toNanos(3));
                client.setSoTimeout(remaining(readEnd));
                InputStream in = new BufferedInputStream(client.getInputStream());
                ByteArrayOutputStream header = new ByteArrayOutputStream();
                int tail = 0;
                while (header.size() < 16384 && tail != 0x0d0a0d0a) {
                    remaining(readEnd);
                    int b = in.read();
                    if (b < 0) break;
                    tail = (tail << 8) | b;
                    header.write(b);
                }
                if (tail != 0x0d0a0d0a) continue;
                String[] line = header.toString("US-ASCII").split("\r\n", 2)[0].split(" ");
                if (line.length == 3 && line[0].equals("GET") && line[1].startsWith("/callback?") && line[1].indexOf('#') < 0) {
                    String seen = null;
                    boolean duplicate = false;
                    for (String part : line[1].substring(10).split("&")) {
                        String[] pair = part.split("=", 2);
                        String key = URLDecoder.decode(pair[0], "UTF-8");
                        String value = pair.length < 2 ? "" : URLDecoder.decode(pair[1], "UTF-8");
                        if (key.equals("state")) { duplicate |= seen != null; seen = value; }
                        if (key.equals("code")) { duplicate |= code != null; code = value; }
                        if (key.equals("error")) denied = true;
                    }
                    if (!state.equals(seen) || duplicate) { code = null; denied = false; }
                }
                boolean matched = denied || (code != null && !code.isEmpty());
                byte[] body = (matched ? PAGE : "无效的回调。请返回应用重试。").getBytes(StandardCharsets.UTF_8);
                String headers = "HTTP/1.1 " + (matched ? "200 OK" : "400 Bad Request") + "\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Length: " + body.length + "\r\n\r\n";
                // Browser disconnect after validation must not discard the callback.
                try { client.getOutputStream().write(headers.getBytes(StandardCharsets.US_ASCII)); client.getOutputStream().write(body); } catch (IOException ignored) {}
                if (!matched) continue;
            } catch (IOException | IllegalArgumentException ignored) {
                if (socket.isClosed()) throw new SocketException();
                continue;
            }
            if (denied) throw new Denied();
            return code;
        }
    }
    static final class Denied extends IOException {}
    private static int remaining(long end) throws SocketTimeoutException {
        long ns = end - System.nanoTime();
        if (ns <= 0) throw new SocketTimeoutException();
        return (int)Math.max(1, TimeUnit.NANOSECONDS.toMillis(ns));
    }
}
