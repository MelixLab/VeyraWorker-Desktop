package app.meow.viewer;

import android.net.Uri;
import org.json.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;


/** One foreground/network generation. No shared cache or redirects. */
final class Feed {
    // The relay sends a comment every 15 s. Allow two intervals plus scheduling jitter.
    private static final int STREAM_IDLE_MS = 35000, MAX_SSE_BYTES = 65536;
    final String origin;
    private final String token;
    private boolean closed;
    private final Set<HttpURLConnection> active = new HashSet<>();
    private final Pairing paired;
    Feed(String origin, String token, Pairing paired) { this.origin = origin; this.token = token; this.paired = paired; }
    static String origin(String input) throws Exception {
        URI u = new URI(input.trim());
        if (!"https".equalsIgnoreCase(u.getScheme()) || u.getHost() == null || u.getRawUserInfo() != null || u.getRawQuery() != null || u.getRawFragment() != null || !(u.getRawPath().isEmpty() || u.getRawPath().equals("/"))) throw new IOException();
        return "https://" + u.getRawAuthority();
    }
    static final String USB_ORIGIN = "http://127.0.0.1:8787";
    static boolean usb(String origin) { return BuildConfig.DEBUG && USB_ORIGIN.equals(origin); }
    static String manualOrigin(String input) throws Exception {
        return usb(input.trim()) ? USB_ORIGIN : origin(input);
    }
    void close() {
        List<HttpURLConnection> copy;
        synchronized(this) { closed = true; copy = new ArrayList<>(active); }
        new Thread(() -> { for (HttpURLConnection c : copy) c.disconnect(); }).start();
    }
    private HttpURLConnection open(String path, boolean stream) throws Exception {
        HttpURLConnection c;
        if (paired != null) c = paired.open(path);
        else if (usb(origin)) c = (HttpURLConnection)new URL(USB_ORIGIN + path).openConnection(Proxy.NO_PROXY);
        else c = (javax.net.ssl.HttpsURLConnection)new URL(origin + path).openConnection();
        c.setInstanceFollowRedirects(false); c.setUseCaches(false);
        c.setConnectTimeout(10000); c.setReadTimeout(stream ? STREAM_IDLE_MS : 20000);
        c.setRequestProperty("Authorization", "Bearer " + (paired!=null ? paired.token() : token));
        c.setRequestProperty("Accept", stream ? "text/event-stream" : "application/json");
        c.setRequestProperty("Cache-Control", "no-store, no-cache");
        synchronized(this) { if (closed) throw new IOException(); active.add(c); }
        return c;
    }
    private void release(HttpURLConnection c) { synchronized(this) { active.remove(c); } c.disconnect(); }
    static final class HttpError extends IOException { final int code; HttpError(int code) { this.code = code; } }
    private InputStream body(HttpURLConnection c) throws Exception {
        int code = c.getResponseCode(); if (code != 200) throw new HttpError(code);
        return c.getInputStream();
    }
    private JSONObject json(String path) throws Exception {
        HttpURLConnection c = open(path,false);
        try (InputStream in = body(c)) {
            ByteArrayOutputStream data = new ByteArrayOutputStream(); byte[] buf = new byte[8192]; int n;
            while ((n=in.read(buf)) != -1) { if (data.size()+n > 8*1024*1024) throw new IOException(); data.write(buf,0,n); }
            return new JSONObject(data.toString("UTF-8"));
        } finally { release(c); }
    }
    String command(String id, String text) throws Exception {
        JSONObject request=new JSONObject().put("requestId",UUID.randomUUID().toString()).put("type",id==null?"create":"send");
        if (id!=null) request.put("sessionId",id);
        if (!text.isEmpty()) request.put("text",text);
        byte[] bytes=request.toString().getBytes(StandardCharsets.UTF_8);
        HttpURLConnection c=open("/v1/commands",false);
        try {
            c.setRequestMethod("POST"); c.setDoOutput(true); c.setReadTimeout(40000);
            c.setRequestProperty("Content-Type","application/json"); c.setFixedLengthStreamingMode(bytes.length);
            try(OutputStream out=c.getOutputStream()){out.write(bytes);}
            int code=c.getResponseCode(); if(code<200 || code>=300) throw new HttpError(code);
            try(InputStream in=c.getInputStream(); ByteArrayOutputStream out=new ByteArrayOutputStream()) {
                byte[] buf=new byte[1024]; int n;
                while((n=in.read(buf))!=-1){if(out.size()+n>8192) throw new IOException(); out.write(buf,0,n);}
                String result=new JSONObject(out.toString("UTF-8")).getString("sessionId");
                if(!result.matches("[A-Za-z0-9_-]{1,128}") || (id!=null && !id.equals(result))) throw new IOException();
                return result;
            }
        } finally {release(c);}
    }
    JSONArray sessions() throws Exception { return json("/v1/sessions").getJSONArray("sessions"); }
    JSONObject detail(String id) throws Exception {
        if (id.equals(".") || id.equals("..") || id.isEmpty()) throw new IOException();
        JSONObject d=json("/v1/sessions/"+Uri.encode(id)); if(!id.equals(d.getString("id"))) throw new IOException(); return d;
    }
    /** Bound the wire line before decoding, including ignored SSE fields/comments. */
    private static final class Lines {
        final InputStream in;
        final byte[] line = new byte[MAX_SSE_BYTES];
        boolean afterCR;
        Lines(InputStream in) { this.in = in; }
        String next() throws IOException {
            int size = 0;
            long start = java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime());
            while (true) {
                int b = in.read();
                if (java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime()) - start >= STREAM_IDLE_MS) throw new SocketTimeoutException();
                if (b < 0) throw new EOFException();
                if (afterCR) { afterCR = false; if (b == '\n') continue; }
                if (b == '\r' || b == '\n') {
                    afterCR = b == '\r';
                    return new String(line, 0, size, StandardCharsets.UTF_8);
                }
                if (size == line.length) throw new IOException();
                line[size++] = (byte)b;
            }
        }
    }
    interface Listener { void ready(); void change(String id); }
    void events(Listener listener) throws Exception {
        HttpURLConnection c = open("/v1/events",true);
        try (InputStream in = new BufferedInputStream(body(c))) {
            Lines r = new Lines(in);
            String type = c.getContentType(); if(type == null || !"text/event-stream".equalsIgnoreCase(type.split(";",2)[0].trim())) throw new IOException();
            listener.ready(); String event="", line; StringBuilder data=new StringBuilder();
            while (true) {
                line=r.next();
                if(line.isEmpty()) {
                    if(event.equals("change") && data.length()>0) listener.change(new JSONObject(data.toString()).getString("id"));
                    event=""; data.setLength(0); continue;
                }
                int k=line.indexOf(':'); String field=k<0?line:line.substring(0,k), value=k<0?"":line.substring(k+1);
                if(value.startsWith(" ")) value=value.substring(1);
                if(field.equals("event")) event=value;
                if(field.equals("data")) { if(data.length()+value.length()+1>MAX_SSE_BYTES) throw new IOException(); data.append(value).append('\n'); }
            }
        } finally { release(c); }
    }
}
