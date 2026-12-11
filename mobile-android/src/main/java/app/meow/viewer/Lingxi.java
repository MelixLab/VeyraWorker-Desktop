package app.meow.viewer;

import android.net.Uri;
import android.util.Base64;
import org.json.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import javax.net.ssl.HttpsURLConnection;

/** Only the configured main site may receive account credentials. No relay dependency. */
final class Lingxi {
    static final String SITE=BuildConfig.ACCOUNT_ORIGIN, CLIENT=BuildConfig.PUBLIC_CLIENT;
    static final class Http extends IOException { final int status; Http(int n){status=n;} }
    static JSONObject request(String path,String bearer,String type,String body) throws Exception {
        HttpsURLConnection c=(HttpsURLConnection)new URL(SITE+path).openConnection();
        try {
            c.setInstanceFollowRedirects(false); c.setUseCaches(false); c.setConnectTimeout(20000); c.setReadTimeout(90000);
            c.setRequestProperty("Accept","application/json");
            if(bearer!=null)c.setRequestProperty("Authorization","Bearer "+bearer);
            if(body!=null){byte[] bytes=body.getBytes(StandardCharsets.UTF_8);c.setRequestMethod("POST"); c.setDoOutput(true); c.setFixedLengthStreamingMode(bytes.length);c.setRequestProperty("Content-Type",type);try(OutputStream out=c.getOutputStream()){out.write(bytes);}}
            int n=c.getResponseCode(); if(n<200||n>=300)throw new Http(n);
            try(InputStream in=c.getInputStream()){ByteArrayOutputStream out=new ByteArrayOutputStream();byte[] buf=new byte[8192];int len;while((len=in.read(buf))!=-1){if(out.size()+len>2097152)throw new IOException();out.write(buf,0,len);}return new JSONObject(out.toString("UTF-8"));}
        }finally{c.disconnect();}
    }
    static String b64(byte[] b){return Base64.encodeToString(b,Base64.NO_WRAP|Base64.NO_PADDING|Base64.URL_SAFE);}
    static String nonce(){byte[] b=new byte[32];new SecureRandom().nextBytes(b);return b64(b);}
    static class Login implements Closeable {
        final ServerSocket socket; final String redirect,state=nonce(),verifier=nonce(); final Uri authorize;
        private static void requireWorker(){
            if(android.os.Looper.myLooper()==android.os.Looper.getMainLooper())throw new IllegalStateException("Login network I/O requires a worker thread");
        }
        Login() throws Exception {
            requireWorker();
            String challenge=b64(MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
            socket=new ServerSocket(0,4,InetAddress.getByName("::1")); redirect="http://[::1]:"+socket.getLocalPort()+"/callback";
            authorize=Uri.parse(SITE+"/oauth/authorize").buildUpon().appendQueryParameter("client_id",CLIENT).appendQueryParameter("redirect_uri",redirect).appendQueryParameter("response_type","code").appendQueryParameter("scope","profile agent").appendQueryParameter("state",state).appendQueryParameter("code_challenge",challenge).appendQueryParameter("code_challenge_method","S256").build();
        }
        public void close(){try{socket.close();}catch(IOException ignored){}}
        JSONObject finish() throws Exception {
            requireWorker();
            String code = LoginCallback.await(socket, state, 300000);
            close();
            String form=new Uri.Builder().appendQueryParameter("grant_type","authorization_code").appendQueryParameter("client_id",CLIENT).appendQueryParameter("redirect_uri",redirect).appendQueryParameter("code",code).appendQueryParameter("code_verifier",verifier).build().getEncodedQuery();
            return request("/oauth/token",null,"application/x-www-form-urlencoded",form);
        }
    }
    static JSONObject profile(String token)throws Exception {
        JSONObject u=request("/oauth/userinfo",token,null,null);
        String username=u.optString("username",u.optString("preferred_username",""));
        String name=u.optString("nickname",u.optString("name",username));
        JSONObject result=new JSONObject().put("name",name).put("username",username).put("sub",u.optString("sub")).put("level",u.optInt("level")).put("vip",u.optBoolean("vip"));
        if(!u.isNull("avatar")){
            URI avatar=new URI(SITE+"/").resolve(u.getString("avatar"));
            if("https".equalsIgnoreCase(avatar.getScheme()) && avatar.getHost()!=null && avatar.getUserInfo()==null)result.put("avatar",avatar.toASCIIString());
        }
        return result;
    }
    static java.util.ArrayList<String> models(String token)throws Exception {
        return ChatProtocol.modelIds(request(ChatProtocol.MODELS,token,null,null));
    }
    static String chat(String token,String model,JSONArray messages)throws Exception {
        return ChatProtocol.reply(request(ChatProtocol.COMPLETIONS,token,"application/json",ChatProtocol.payload(model,messages).toString()));
    }
    interface Delta { void text(String value); }
    private static final int MAX_STREAM_BYTES = 4*1024*1024;
    private static String read(InputStream in,int limit)throws IOException{
        try(ByteArrayOutputStream out=new ByteArrayOutputStream()){byte[] buf=new byte[8192];int len;
            while((len=in.read(buf))!=-1){if(out.size()+len>limit)throw new IOException();out.write(buf,0,len);}
            return out.toString("UTF-8");}
    }
    /** One SSE event: `data:` lines joined by newline, null at end of stream. */
    private static String event(InputStream in)throws IOException{
        ByteArrayOutputStream data=null;
        byte[] line=new byte[8192];
        while(true){
            int size=0;boolean eof=false;
            while(true){
                int b=in.read();
                if(b<0){eof=true;break;}
                if(b=='\n')break;
                if(b=='\r')continue;
                if(size==line.length)throw new IOException();
                line[size++]=(byte)b;
            }
            if(eof&&size==0)return data==null?null:data.toString("UTF-8");
            if(size==0){if(data!=null)return data.toString("UTF-8");if(eof)return null;continue;}
            String text=new String(line,0,size,StandardCharsets.UTF_8);
            int colon=text.indexOf(':');
            String field=colon<0?text:text.substring(0,colon),value=colon<0?"":text.substring(colon+1);
            if(value.startsWith(" "))value=value.substring(1);
            if(field.equals("data")){
                if(data==null)data=new ByteArrayOutputStream();
                if(data.size()>0)data.write('\n');
                byte[] bytes=value.getBytes(StandardCharsets.UTF_8);
                if(data.size()+bytes.length>MAX_STREAM_BYTES)throw new IOException();
                data.write(bytes,0,bytes.length);
            }
            if(eof)return data==null?null:data.toString("UTF-8");
        }
    }
    /** Streamed completion. Falls back to a single JSON body when the gateway ignores
     *  `stream:true`, so a strict proxy still produces one (unpainted) reply. */
    static String chatStream(String token,String model,JSONArray messages,Delta sink)throws Exception {
        byte[] body=ChatProtocol.streamPayload(model,messages).toString().getBytes(StandardCharsets.UTF_8);
        HttpsURLConnection c=(HttpsURLConnection)new URL(SITE+ChatProtocol.COMPLETIONS).openConnection();
        try{
            c.setInstanceFollowRedirects(false);c.setUseCaches(false);c.setConnectTimeout(20000);c.setReadTimeout(120000);
            c.setRequestMethod("POST");c.setDoOutput(true);
            c.setRequestProperty("Accept","text/event-stream");
            c.setRequestProperty("Authorization","Bearer "+token);
            c.setRequestProperty("Content-Type","application/json");
            c.setFixedLengthStreamingMode(body.length);
            try(OutputStream out=c.getOutputStream()){out.write(body);}
            int code=c.getResponseCode();
            if(code<200||code>=300)throw new Http(code);
            String type=c.getContentType();
            if(type==null||!"text/event-stream".equalsIgnoreCase(type.split(";",2)[0].trim())){
                String whole=ChatProtocol.reply(new JSONObject(read(c.getInputStream(),MAX_STREAM_BYTES)));
                sink.text(whole);return whole;
            }
            StringBuilder all=new StringBuilder();
            try(InputStream in=new BufferedInputStream(c.getInputStream())){
                String data;
                while((data=event(in))!=null){
                    String piece=ChatProtocol.delta(data);
                    if(piece!=null&&!piece.isEmpty()){all.append(piece);sink.text(piece);}
                }
            }
            if(all.length()==0)throw new IOException();
            return all.toString();
        }finally{c.disconnect();}
    }
}
