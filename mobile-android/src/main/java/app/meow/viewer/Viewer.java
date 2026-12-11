package app.meow.viewer;

import android.app.Activity;
import android.content.Context;
import android.net.*;
import android.os.*;
import android.view.WindowManager;
import android.widget.Toast;
import org.json.*;
import java.util.*;
import java.util.concurrent.*;

public final class Viewer extends PairActivity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private ConnectivityManager cm;
    private ConnectivityManager.NetworkCallback callback;
    private Network network;
    private WorkUi ui;
    private String origin, token, selected;
    private Pairing paired;
    private boolean manualControl;
    private Feed feed;
    private boolean foreground, ready, busy, dirty, posting;
    private int selectionVersion, retrySeconds=1;
    private final Runnable retry=this::start;
    private final Runnable renew=()->{stop();start();};

    @Override public void onCreate(Bundle state) {
        super.onCreate(null);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        cm=(ConnectivityManager)getSystemService(Context.CONNECTIVITY_SERVICE);
        ui=new WorkUi(this);
        paired=Pairing.restore(this);
        if(paired!=null) connected(paired); else form("");
        if(state==null && getIntent().getData()!=null) Pairing.review(this,getIntent().getData());
    }
    @Override protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        if(intent.getData()!=null) Pairing.review(this,intent.getData());
    }

    void connected(Pairing p) {
        stop(); paired=p; origin=p.origin; token=null; selected=null; openWorkspace();
    }
    private void openWorkspace() {
        ui.workspace(paired!=null || manualControl); state(getString(R.string.connecting)); syncNetwork(); start();
    }
    private void form(String message) { ui.form(message); }
    void manual(String host,String secret, boolean control) {
        try {
            if(!secret.matches("[!-~]+")) throw new IllegalArgumentException();
            origin=Feed.manualOrigin(host);
        } catch(Exception e){ ui.formError(getString(R.string.invalid)); return; }
        manualControl=control; token=secret; openWorkspace();
    }
    void disconnect() {
        stop(); if(paired!=null) paired.forget(this);
        paired=null; selected=null; origin=null; token=null; form(getString(R.string.disconnected));
    }
    private void state(String label){ ui.state(label,ready,posting); }
    void create() { submit(null, ""); }
    void send(String text) { if(!text.isEmpty()) submit(selected,text); }
    private void submit(String id,String text) {
        Feed f=feed; int version=selectionVersion;
        if(f==null || !ready || posting || (paired==null && !manualControl) || text.length()>65536)return;
        posting=true; ui.commandError(""); state("正在提交…");
        workers.execute(()->{try {
            // The relay's create-with-text command creates the session and submits its first turn.
            String target=f.command(id,text);
            main.post(()->{if(feed!=f)return; posting=false; state("实时同步");
                if(version==selectionVersion){ ui.resetDraft(); select(target); }});
        } catch(Exception e){main.post(()->{if(feed!=f)return; posting=false; state("实时同步");
            String code=e instanceof Feed.HttpError?" (HTTP "+((Feed.HttpError)e).code+")":"";
            ui.commandError("操作未确认"+code+"。请先查看会话，再决定是否重试。");});}});
    }
    void select(String id) {
        ui.closeDrawer();
        if(!Objects.equals(selected,id)) { selected=id; selectionVersion++; ui.selection(id); }
        refresh();
    }
    @Override public void onBackPressed() {
        if(ui.closeDrawer()) return;
        if(selected!=null) select(null); else super.onBackPressed();
    }
    @Override protected void onStart() {
        super.onStart(); foreground=true;
        callback=new ConnectivityManager.NetworkCallback(){
            private void update(){ main.post(()->{ if(callback==this) syncNetwork(); }); }
            @Override public void onAvailable(Network n){update();}
            @Override public void onLost(Network n){update();}
            @Override public void onCapabilitiesChanged(Network n, NetworkCapabilities caps){
                main.post(()->{ if(callback==this && n.equals(cm.getActiveNetwork())) setNetwork(validated(caps) ? n : null); });
            }
        }; cm.registerDefaultNetworkCallback(callback); syncNetwork(); start();
    }
    private void syncNetwork() {
        Network n=cm.getActiveNetwork(); setNetwork(n!=null && validated(cm.getNetworkCapabilities(n)) ? n : null);
    }
    private static boolean validated(NetworkCapabilities caps) {
        return caps!=null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }
    private void setNetwork(Network n) {
        if(Objects.equals(n,network)) return;
        network=n; if(Feed.usb(origin)) return; retrySeconds=1; stop(); start();
    }
    @Override protected void onStop() { foreground=false; cm.unregisterNetworkCallback(callback); callback=null; network=null; stop(); super.onStop(); }
    @Override protected void onDestroy(){workers.shutdownNow(); super.onDestroy();}
    private void stop() {
        if(posting && ui!=null) ui.commandError("连接已中断，操作结果未知。请先查看会话，不要重复发送。");
        main.removeCallbacks(renew); main.removeCallbacks(retry); Feed old=feed; feed=null; if(old!=null) old.close(); ready=false; posting=false; busy=false; dirty=false; if(ui!=null) ui.clear();
        if((token!=null || paired!=null) && ui!=null) state(getString(R.string.offline));
    }
    private void failed(Feed f,Exception e) {
        if(feed!=f) return; stop();
        if(e instanceof Feed.HttpError && (((Feed.HttpError)e).code==401 || ((Feed.HttpError)e).code==403)) {
            if(paired!=null && ((Feed.HttpError)e).code==401 && paired.remaining()<=0) {main.postDelayed(retry,1000); return;}
            if(paired!=null) paired.forget(this); paired=null; origin=null; token=null; selected=null; form(getString(R.string.denied)); return;
        }
        state(getString(R.string.retry,retrySeconds)); main.postDelayed(retry,retrySeconds*1000L); retrySeconds=Math.min(30,retrySeconds*2);
    }
    private void start() {
        if(!foreground || (paired==null && token==null) || feed!=null) return;
        if(network==null && !Feed.usb(origin)){state(getString(R.string.offline)); return;}
        Feed f=new Feed(origin,token,paired); feed=f; state(getString(R.string.connecting));
        workers.execute(()->{try { f.events(new Feed.Listener(){
            public void ready(){main.post(()->{if(feed==f){ready=true; state("实时同步"); if(paired!=null) main.postDelayed(renew,Math.max(0,paired.remaining())); refresh();}});}
            public void change(String id){main.post(()->{if(feed==f) refresh();});}
        }); }catch(Exception e){main.post(()->failed(f,e));} });
    }
    /** Serialize snapshots; events during a GET schedule a trailing fetch. */
    private void refresh() {
        if(!ready) return; if(busy){dirty=true; return;} busy=true;
        Feed f=feed; String id=selected; int version=selectionVersion;
        workers.execute(()->{
            try {
                List<WorkUi.Item> sessions=new ArrayList<>(), messages=new ArrayList<>();
                JSONArray index=f.sessions();
                for(int i=0;i<index.length();i++) {
                    JSONObject s=index.getJSONObject(i);
                    sessions.add(new WorkUi.Item(s.getString("id"),s.getString("title"),
                        java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT,java.text.DateFormat.SHORT).format(new Date(s.getLong("updatedAt")))));
                }
                String title="Work";
                if(id!=null) {
                    JSONObject d=f.detail(id); title=d.getString("title"); JSONArray a=d.getJSONArray("messages");
                    for(int i=0;i<a.length();i++) {
                        JSONObject m=a.getJSONObject(i); String role=m.getString("role");
                        if(!role.equals("assistant") && !role.equals("user")) throw new JSONException("role");
                        messages.add(new WorkUi.Item(role,m.getString("text"),getString(role.equals("assistant") ? R.string.assistant_role : R.string.user_role)));
                    }
                }
                String heading=title;
                main.post(()->{if(feed!=f)return; busy=false;
                    if(selectionVersion==version){ ui.snapshot(heading,sessions,messages); retrySeconds=1; }
                    if(dirty){dirty=false;refresh();}
                });
            } catch(Exception e){main.post(()->{if(feed!=f)return; busy=false;
                if(version!=selectionVersion){dirty=false;refresh();}
                else if(id!=null && e instanceof Feed.HttpError && ((Feed.HttpError)e).code==404){dirty=false;select(null);}
                else failed(f,e);
            });}
        });
    }
}
