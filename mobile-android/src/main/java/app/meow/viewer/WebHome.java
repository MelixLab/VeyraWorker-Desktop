package app.meow.viewer;

import android.content.Intent;
import android.net.Uri;
import android.os.*;
import android.view.WindowManager;
import android.webkit.WebView;
import android.widget.*;
import org.json.*;
import java.util.concurrent.*;

/** Non-exported owner of the packaged document, account and independent device session. */
public final class WebHome extends PairActivity {
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ExecutorService pool=Executors.newFixedThreadPool(4);
    private WebView page;
    private AccountSession account;
    private LoginCoordinator login;
    private Pairing pairing;
    private Feed feed;
    private boolean foreground,ready;
    private int backoff=1, accountVersion;
    private String loginId;
    private final Runnable retry=this::connect;
    private final Runnable renew=()->{disconnect();connect();};

    @Override public void onCreate(Bundle state){
        super.onCreate(null); getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        account=new AccountSession(this); pairing=Pairing.restore(this);
        login=(LoginCoordinator)getLastNonConfigurationInstance(); if(login==null)login=new LoginCoordinator();
        page=TrustedPage.create(this,this::call);
        if(page==null){TextView error=new TextView(this);error.setText("请更新 Android System WebView 后重新打开。");setContentView(error);return;}
        setContentView(page);page.loadUrl(TrustedPage.PAGE);
        if(state==null)route(getIntent());
    }
    @Override protected void onNewIntent(Intent i){super.onNewIntent(i);route(i);}
    private void route(Intent i){Uri u=i.getData();if(u==null || page==null)return;
        if(LoginCallback.RETURN.equals(u.toString())){if(!account.valid())login.interruptedReturn();}
        else Pairing.review(this,u);
    }
    @Override public Object onRetainNonConfigurationInstance(){return login;}
    @Override protected void onStart(){super.onStart();foreground=true;connect();login.attach(new LoginCoordinator.Ui(){
        public void open(Uri uri){startActivity(new Intent(Intent.ACTION_VIEW,uri));}
        public void message(String msg){if(msg!=null){Toast.makeText(WebHome.this,msg,Toast.LENGTH_SHORT).show();if(!login.pending() && loginId!=null){reply(loginId,false,msg);loginId=null;}}}
        public void complete(JSONObject token){try{account.save(token);accountVersion++;if(loginId!=null)reply(loginId,true,null);event("refresh",null);}catch(Exception e){account.clear();if(loginId!=null)reply(loginId,false,"无法安全保存账号");}loginId=null;}
    });}
    @Override protected void onStop(){foreground=false;login.detach();disconnect();super.onStop();}
    @Override protected void onDestroy(){if(!isChangingConfigurations())login.stop(null);login.detach();pool.shutdownNow();if(page!=null){page.destroy();page=null;}super.onDestroy();}
    @Override void connected(Pairing p){disconnect();pairing=p;backoff=1;event("refresh",null);connect();}
    private void disconnect(){main.removeCallbacks(retry);main.removeCallbacks(renew);ready=false;Feed old=feed;feed=null;if(old!=null)old.close();if(pairing!=null)event("offline",null);}
    private void connect(){
        if(!foreground || page==null || pairing==null || feed!=null)return;
        Feed f=feed=new Feed(pairing.origin,null,pairing);
        pool.execute(()->{try{f.events(new Feed.Listener(){
            public void ready(){main.post(()->{if(f!=feed)return;ready=true;backoff=1;event("refresh",null);main.postDelayed(renew,Math.max(1,pairing.remaining()));});}
            public void change(String id){main.post(()->{if(feed==f)event("change",object("id",id));});}
        });}catch(Exception ex){main.post(()->{if(feed!=f)return;disconnect();
            if(ex instanceof Feed.HttpError){int code=((Feed.HttpError)ex).code;
                if(code==403 || (code==401 && pairing.remaining()>0)){pairing.forget(this);pairing=null;event("refresh",null);return;}}
            main.postDelayed(retry,backoff*1000L);backoff=Math.min(30,backoff*2);});}});
    }
    private static JSONObject object(String key,Object value){try{return new JSONObject().put(key,value);}catch(JSONException impossible){throw new IllegalArgumentException(impossible);}}
    private static JSONObject delta(String id,String text){try{return new JSONObject().put("id",id).put("text",text);}catch(JSONException impossible){throw new IllegalArgumentException(impossible);}}
    // Quote JSON as data, not as JavaScript (including U+2028/U+2029 on older engines).
    private void emit(String fn,JSONArray args){if(page==null)return;
        String data=JSONObject.quote(args.toString()).replace("\u2028","\\u2028").replace("\u2029","\\u2029");
        page.evaluateJavascript("window."+fn+" && window."+fn+".apply(null,JSON.parse("+data+"))",null);
    }
    private void event(String type,Object value){emit("workEvent",new JSONArray().put(type).put(value));}
    private void reply(String id,boolean ok,Object value){emit("workReply",new JSONArray().put(id).put(ok).put(value));}
    private void call(String packet){
        if(packet==null || packet.length()>2000000)return;
        try{
            JSONArray a=new JSONArray(packet);String id=a.getString(0),method=a.getString(1); if(id.length()>128)return;
            JSONObject args;try{args=new JSONObject(a.getString(2));}catch(JSONException e){reply(id,false,"Invalid arguments");return;}
            if(!foreground){reply(id,false,"应用不在前台");return;}
            switch(method){
                case "pair": scanPairingCode();reply(id,true,null);return;
                case "login": if(Lingxi.SITE.isEmpty() || Lingxi.CLIENT.isEmpty()){reply(id,false,"未配置公开 OAuth 客户端");return;}
                    if(login.pending()){reply(id,false,"登录正在进行");return;} loginId=id;login.start();return;
                case "logout": login.stop("已退出");account.clear();accountVersion++;reply(id,true,null);event("refresh",null);return;
                case "openExternal": {
                    // Markdown 里的链接交给系统浏览器；只放行 http(s)，绝不加载进 WebView
                    String href=args.optString("url","");
                    try{Uri u=Uri.parse(href);String s=u.getScheme();
                        if(s==null || !(s.equalsIgnoreCase("http")||s.equalsIgnoreCase("https")) || u.getHost()==null)throw new IllegalArgumentException();
                        startActivity(new Intent(Intent.ACTION_VIEW,u));reply(id,true,null);
                    }catch(Exception e){reply(id,false,"链接无效");}
                    return;
                }
            }
            final String token=account.valid()?account.token:null; final int version=accountVersion;
            final Feed f=ready?feed:null;final boolean paired=pairing!=null;
            final boolean device=method.equals("sessions")||method.equals("detail")||method.equals("create")||method.equals("send");
            pool.execute(()->{try{
                Object result;
                if(device){if(f==null)throw new IllegalStateException();String sid=null;
                    if(method.equals("detail") || method.equals("send")){sid=args.getString("id");if(!sid.matches("[A-Za-z0-9_-]{1,128}"))throw new IllegalArgumentException();}
                    if(method.equals("sessions"))result=object("sessions",f.sessions());
                    else if(method.equals("detail"))result=f.detail(sid);
                    else {String text=args.optString("text","");if(text.length()>65536 || (sid!=null && text.isEmpty()))throw new IllegalArgumentException();result=object("sessionId",f.command(sid,text));}
                }else if(method.equals("bootstrap")){
                    JSONObject b=object("paired",paired).put("account",JSONObject.NULL).put("models",new JSONArray());
                    if(token!=null){b.put("account",Lingxi.profile(token));b.put("models",new JSONArray(Lingxi.models(token)));} result=b;
                }else if(method.equals("cloudChat") && token!=null){result=object("text",Lingxi.chat(token,args.getString("model"),args.getJSONArray("messages")));}
                else if(method.equals("cloudChatStream") && token!=null){
                    // Paint each delta as it arrives; the final reply is still returned so the
                    // page can commit the exact text even if a delta was dropped.
                    final String call=id;
                    String whole=Lingxi.chatStream(token,args.getString("model"),args.getJSONArray("messages"),
                        piece->main.post(()->{if(version==accountVersion)event("delta",delta(call,piece));}));
                    result=object("text",whole);
                }
                else throw new IllegalArgumentException();
                main.post(()->{if((device && (!ready || feed!=f)) || (!device && version!=accountVersion))reply(id,false,"状态已更改，请刷新");else reply(id,true,result);});
            }catch(Exception e){main.post(()->reply(id,false,device?"电脑请求未确认，请刷新后再试":"账号请求失败，请检查网络或重新登录"));}});
        }catch(JSONException ignored){}
    }
}
