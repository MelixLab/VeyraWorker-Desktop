package app.meow.viewer;

import android.content.Context;
import android.net.Uri;
import android.webkit.*;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.io.*;
import java.util.*;

/** The only document is APK-owned; nothing loaded from an intent or a relay is HTML. */
final class TrustedPage extends WebViewClient {
    static final String ORIGIN="https://work.invalid", PAGE=ORIGIN+"/index.html";
    // 头像来自云端账号，可能是 https 地址；会话图片在 JS 层已限制为 data: 内联位图
    private static final String POLICY="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    private final Context context;
    TrustedPage(Context c){context=c;}
    interface Calls { void receive(String json); }
    static WebView create(Context c,Calls calls){
        if(!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return null;
        WebView v=new WebView(c);
        WebSettings s=v.getSettings(); s.setAllowFileAccess(false); s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false); s.setAllowUniversalAccessFromFileURLs(false);
        s.setJavaScriptEnabled(true); s.setSupportMultipleWindows(false); s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW); s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        CookieManager.getInstance().setAcceptThirdPartyCookies(v,false);
        v.setSaveEnabled(false); v.setWebViewClient(new TrustedPage(c));
        WebViewCompat.addWebMessageListener(v,"WorkPort",Collections.singleton(ORIGIN),(view,msg,source,main,reply)->{
            if(main && ORIGIN.equals(source.toString()) && PAGE.equals(view.getUrl()) && msg.getType()==0) calls.receive(msg.getData());
        });
        return v;
    }
    @Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest req){return true;}
    private static WebResourceResponse denied(){return new WebResourceResponse("text/plain","utf-8",403,"Denied",Collections.emptyMap(),new ByteArrayInputStream(new byte[0]));}
    @Override public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest r){
        Uri u=r.getUrl(); String path=u.getEncodedPath();
        if(!"GET".equals(r.getMethod()) || !"https".equals(u.getScheme()))return denied();
        if(!"work.invalid".equals(u.getEncodedAuthority())) {
            // Only an img element can use a remote URL under the document policy.
            return !r.isForMainFrame() && !"work.invalid".equalsIgnoreCase(u.getHost()) ? null : denied();
        }
        boolean index=PAGE.equals(u.toString());
        if(r.isForMainFrame()!=index || path==null || !(index || path.equals("/host.js") || path.matches("/assets/[A-Za-z0-9_-]+\\.[A-Za-z0-9]+")))return denied();
        String ext=path.substring(path.lastIndexOf('.')+1);
        String mime=index?"text/html":ext.equals("js")?"application/javascript":ext.equals("css")?"text/css":MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        if(mime==null || (!index && mime.equals("text/html")))return denied();
        try {
            Map<String,String> headers=new HashMap<>(); headers.put("Content-Security-Policy",POLICY); headers.put("X-Content-Type-Options","nosniff"); headers.put("Cache-Control","no-store"); headers.put("Referrer-Policy","no-referrer");
            return new WebResourceResponse(mime,"UTF-8",200,"OK",headers,context.getAssets().open(path.substring(1)));
        }catch(IOException e){return denied();}
    }
}
