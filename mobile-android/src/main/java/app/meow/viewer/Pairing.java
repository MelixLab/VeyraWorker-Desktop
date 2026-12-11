package app.meow.viewer;

import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.widget.EditText;
import android.widget.Toast;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.security.spec.ECGenParameterSpec;
import java.util.UUID;
import javax.net.ssl.*;

/** One device identity bound to one exact relay origin and leaf SPKI. */
final class Pairing {
    final String origin;
    private final String pin, alias;
    private final SSLSocketFactory sockets;
    private String token;
    private volatile long expires;

    private Pairing(String origin, String pin, String alias) throws Exception {
        this.origin = Feed.origin(origin);
        this.pin = pin;
        this.alias = alias;
        if (!pin.matches("[A-Za-z0-9_-]{43}=?")) throw new IOException();
        byte[] expected = Base64.decode(pin, Base64.URL_SAFE);
        if (expected.length != 32) throw new IOException();
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new TrustManager[]{new X509TrustManager() {
            public void checkClientTrusted(X509Certificate[] chain,String auth) throws CertificateException {throw new CertificateException();}
            public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
            public void checkServerTrusted(X509Certificate[] chain,String auth) throws CertificateException {
                try {
                    if (chain != null && chain.length > 0 && MessageDigest.isEqual(expected, digest(chain[0].getPublicKey().getEncoded()))) return;
                } catch (GeneralSecurityException e) {throw new CertificateException(e);}
                throw new CertificateException("Relay pin mismatch");
            }
        }}, null);
        sockets = tls.getSocketFactory();
    }
    private static byte[] digest(byte[] bytes) throws GeneralSecurityException {return MessageDigest.getInstance("SHA-256").digest(bytes);}
    private static String b64(byte[] bytes){return Base64.encodeToString(bytes,Base64.NO_WRAP);}
    private static KeyStore store() throws Exception {KeyStore ks=KeyStore.getInstance("AndroidKeyStore"); ks.load(null); return ks;}
    private byte[] spki() throws Exception {return store().getCertificate(alias).getPublicKey().getEncoded();}
    private static SharedPreferences prefs(Context c){return c.getSharedPreferences("pairedRelay",Context.MODE_PRIVATE);}
    static Pairing restore(Context c) {
        SharedPreferences p=prefs(c);
        try {return new Pairing(p.getString("origin",null),p.getString("pin",null),p.getString("alias",null));}
        catch(Exception absent){return null;}
    }
    private void deleteKey(){try {store().deleteEntry(alias);} catch(Exception ignored){}}
    void forget(Context c){prefs(c).edit().clear().apply(); deleteKey();}
    HttpsURLConnection open(String path) throws Exception {
        if (!path.startsWith("/") || path.startsWith("//") || path.contains("\\")) throw new IOException();
        URL base=new URL(origin), url=new URL(origin+path);
        if (!base.getProtocol().equals(url.getProtocol()) || !base.getAuthority().equals(url.getAuthority())) throw new IOException();
        HttpsURLConnection c=(HttpsURLConnection)url.openConnection();
        c.setSSLSocketFactory(sockets);
        // The explicitly approved pin authenticates this host even for a LAN/IP self-signed certificate.
        c.setHostnameVerifier((host,session)->base.getHost().equalsIgnoreCase(host));
        c.setInstanceFollowRedirects(false); c.setUseCaches(false);
        c.setConnectTimeout(10000); c.setReadTimeout(20000); return c;
    }
    private JSONObject post(String path, JSONObject json, boolean response) throws Exception {
        HttpsURLConnection c=open(path);
        try {
            c.setRequestMethod("POST"); c.setDoOutput(true); c.setRequestProperty("Content-Type","application/json");
            byte[] bytes=json.toString().getBytes(StandardCharsets.UTF_8); c.setFixedLengthStreamingMode(bytes.length);
            try(OutputStream out=c.getOutputStream()){out.write(bytes);}
            int code=c.getResponseCode(); if(code<200 || code>=300) throw new Feed.HttpError(code);
            if(!response) return null;
            try(InputStream in=c.getInputStream(); ByteArrayOutputStream out=new ByteArrayOutputStream()) {
                byte[] buf=new byte[4096]; int n;
                while((n=in.read(buf))!=-1){if(out.size()+n>65536) throw new IOException(); out.write(buf,0,n);}
                return new JSONObject(out.toString("UTF-8"));
            }
        } finally {c.disconnect();}
    }
    long remaining(){return expires-System.currentTimeMillis();}
    synchronized String token() throws Exception {
        if(token!=null && System.currentTimeMillis()<expires) return token;
        JSONObject req=new JSONObject().put("publicKey",b64(spki()));
        String challenge=post("/challenge",req,true).getString("challenge");
        Signature sig=Signature.getInstance("SHA256withECDSA"); sig.initSign((PrivateKey)store().getKey(alias,null));
        sig.update(challenge.getBytes(StandardCharsets.UTF_8));
        JSONObject session=post("/session",req.put("challenge",challenge).put("signature",b64(sig.sign())),true);
        String next=session.getString("token"); long until=session.getLong("expiresAt");
        if(!next.matches("[!-~]+") || until<=System.currentTimeMillis()) throw new IOException();
        expires=until; return token=next;
    }
    static void paste(PairActivity a){
        EditText text=new EditText(a); text.setSingleLine(); text.setHint("veyrapair://pair?…"); text.setSaveEnabled(false);
        new AlertDialog.Builder(a).setTitle("扫描电脑二维码，或粘贴配对链接").setView(text)
            .setNeutralButton("打开相机",(d,w)->a.scanPairingCode())
            .setPositiveButton("查看配对信息",(d,w)->review(a,Uri.parse(text.getText().toString().trim()))).setNegativeButton("取消",null).show();
    }
    private static String param(Uri u,String name) throws IOException {
        java.util.List<String> values=u.getQueryParameters(name);
        if(values.size()!=1 || values.get(0).isEmpty()) throw new IOException(); return values.get(0);
    }
    static void review(PairActivity a, Uri u){
        try {
            if(!"veyrapair".equals(u.getScheme()) || !"pair".equals(u.getEncodedAuthority()) || !u.getPath().isEmpty() || u.getFragment()!=null) throw new IOException();
            Pairing p=new Pairing(param(u,"origin"),param(u,"pin"),"relay-"+UUID.randomUUID()); String ticket=param(u,"ticket");
            new AlertDialog.Builder(a).setTitle("与这台电脑配对？").setMessage("要连接到 "+p.origin+" 吗？仅当链接来自你自己的电脑时才继续。")
                .setPositiveButton("配对",(d,w)->p.register(a,ticket)).setNegativeButton("取消",null).show();
        } catch(Exception e){Toast.makeText(a,"配对链接无效",Toast.LENGTH_LONG).show();}
    }
    private static boolean alive(PairActivity a){return !a.isFinishing() && !a.isDestroyed();}
    private void register(PairActivity a,String ticket){
        new Thread(()->{try {
            KeyPairGenerator gen=KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC,"AndroidKeyStore");
            gen.initialize(new KeyGenParameterSpec.Builder(alias,KeyProperties.PURPOSE_SIGN).setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256).build());
            byte[] pub=gen.generateKeyPair().getPublic().getEncoded(); StringBuilder hex=new StringBuilder();
            String urlFingerprint=Base64.encodeToString(digest(pub),Base64.URL_SAFE|Base64.NO_PADDING|Base64.NO_WRAP);
            for(byte b:digest(pub)) hex.append(String.format(java.util.Locale.ROOT,"%02x",b&255));
            a.runOnUiThread(()->{if(alive(a)) Toast.makeText(a,"正在向电脑注册…",Toast.LENGTH_SHORT).show();});
            post("/pair",new JSONObject().put("ticket",ticket).put("publicKey",b64(pub)),false);
            a.runOnUiThread(()->{if(!alive(a)){deleteKey();return;}
                new AlertDialog.Builder(a).setTitle("请在电脑上确认").setMessage("请逐位核对设备指纹。只有完整指纹一致时，才在电脑上批准配对，然后点“继续”。\n\nSHA-256（十六进制）：\n"+hex+"\n\n同一指纹（base64url）：\n"+urlFingerprint)
                    .setPositiveButton("继续",(d,w)->activate(a)).setNegativeButton("取消",(d,w)->deleteKey()).setOnCancelListener(d->deleteKey()).show();});
        } catch(Exception e){deleteKey(); a.runOnUiThread(()->{if(alive(a)) Toast.makeText(a,"注册失败，请检查配对链接和中继连接。",Toast.LENGTH_LONG).show();});}}).start();
    }
    private void activate(PairActivity a){new Thread(()->{try {
        token(); a.runOnUiThread(()->{if(!alive(a)){deleteKey(); return;}
            Pairing old=restore(a); prefs(a).edit().putString("origin",origin).putString("pin",pin).putString("alias",alias).apply();
            if(old!=null) old.deleteKey(); a.connected(this);});
    } catch(Exception e){a.runOnUiThread(()->{if(!alive(a)){deleteKey();return;}
        new AlertDialog.Builder(a).setTitle("配对尚未完成").setMessage("请确认电脑已批准配对，并检查网络连接。")
            .setPositiveButton("重试",(d,w)->activate(a)).setNegativeButton("取消",(d,w)->deleteKey()).setOnCancelListener(d->deleteKey()).show();});}}).start();}
}
