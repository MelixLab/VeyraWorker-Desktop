package app.meow.viewer;

import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.*;
import android.view.*;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;
import java.util.*;

/** Native counterparts of the Work rail, ChatHeader, EmptyHero, turn cards and Composer. */
final class WorkUi {
    private static final int BG=0xff0d0d0d, PAPER=0xff191919, INK=0xfff5f5f5, MUTED=0xffaaaaaa,
        LINE=0xff343434, TINT=0xff292929, ACCENT=0xffffffff, LIVE=0xff9ab894;
    private static final int MATCH=-1, WRAP=-2;
    private final Viewer a;
    private FrameLayout root, drawer, stage;
    private LinearLayout page, hero;
    private TextView title, stream, note, send, access, section, formStatus, heroTitle, heroHint;
    private EditText draft;
    private TextView warning,newChat;
    private ListView turns, sessionList;
    private Items messages, sessions;
    private String selected;
    private boolean paired, ready, posting, loaded;

    static final class Item {
        final String key, text, caption;
        Item(String key,String text,String caption){this.key=key;this.text=text;this.caption=caption;}
    }
    WorkUi(Viewer activity) {
        a=activity;
        a.getWindow().setStatusBarColor(0xff0a0a0a); a.getWindow().setNavigationBarColor(0xff0a0a0a);
        a.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE | WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
    }
    private int dp(int n){return Math.round(n*a.getResources().getDisplayMetrics().density);}
    private void pad(View v,int x,int y){v.setPadding(dp(x),dp(y),dp(x),dp(y));}
    private LinearLayout box(boolean vertical){LinearLayout b=new LinearLayout(a);b.setOrientation(vertical?1:0);return b;}
    private void fill(LinearLayout p,View v){boolean column=p.getOrientation()==1;p.addView(v,new LinearLayout.LayoutParams(column?MATCH:0,column?0:WRAP,1));}
    private void gap(LinearLayout p,int n){boolean col=p.getOrientation()==1;p.addView(new View(a),col?1:dp(n),col?dp(n):1);}
    private GradientDrawable shape(int color,int radius,boolean border){GradientDrawable d=new GradientDrawable();d.setColor(color);d.setCornerRadius(dp(radius));if(border)d.setStroke(dp(1),LINE);return d;}
    private TextView text(String s,int size,int color,boolean bold){TextView t=new TextView(a);t.setText(s);t.setTextSize(size);t.setTextColor(color);if(bold)t.setTypeface(Typeface.create("sans-serif-medium",0));return t;}
    private TextView action(String s,boolean primary,Runnable fn){TextView b=text(s,15,primary?PAPER:INK,true);b.setGravity(17);pad(b,12,6);b.setMinHeight(dp(48));b.setFocusable(true);b.setBackground(new RippleDrawable(ColorStateList.valueOf(0x338798aa),shape(primary?ACCENT:PAPER,14,!primary),null));b.setOnClickListener(v->fn.run());return b;}
    private void single(TextView t){t.setSingleLine(true);t.setEllipsize(TextUtils.TruncateAt.END);}
    private ImageView logo(int size,boolean home){ImageView v=new ImageView(a);v.setImageResource(R.drawable.work_logo);v.setScaleType(ImageView.ScaleType.FIT_CENTER);v.setMinimumWidth(dp(size));v.setMinimumHeight(dp(size));if(home){pad(v,8,8);v.setContentDescription("Work 首页");v.setFocusable(true);v.setOnClickListener(w->a.select(null));}else v.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);return v;}
    private void shell(int maxWidth){
        drawer=null; selected=null; ready=false; posting=false; loaded=false;
        root=new FrameLayout(a);root.setBackgroundColor(BG);root.setFocusableInTouchMode(true);
        if(Build.VERSION.SDK_INT>=26) root.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        page=new LinearLayout(a){@Override protected void onMeasure(int w,int h){super.onMeasure(MeasureSpec.makeMeasureSpec(Math.min(dp(maxWidth),MeasureSpec.getSize(w)),MeasureSpec.EXACTLY),h);}};
        page.setOrientation(1);root.addView(page,new FrameLayout.LayoutParams(MATCH,MATCH,Gravity.CENTER));a.setContentView(root);
    }
    private EditText field(String hint,int type){EditText e=new EditText(a);e.setSaveEnabled(false);e.setTextSize(16);e.setTextColor(INK);e.setHintTextColor(MUTED);e.setSingleLine(true);e.setInputType(type);e.setHint(hint);pad(e,14,10);e.setBackground(shape(PAPER,12,true));return e;}
    void form(String message){
        shell(540); draft=null; messages=null; sessions=null; stream=null; turns=null; sessionList=null; hero=null; stage=null;
        ScrollView scroll=new ScrollView(a);scroll.setFillViewport(true);page.addView(scroll,MATCH,MATCH);
        LinearLayout b=box(true);pad(b,24,24);b.setGravity(Gravity.CENTER_VERTICAL);scroll.addView(b);
        b.addView(logo(60,false),dp(60),dp(60));gap(b,14);b.addView(text(a.getString(R.string.app_name),28,INK,true));
        b.addView(text(a.getString(R.string.read_only),16,MUTED,false));gap(b,24);
        b.addView(action("配对电脑",true,()->Pairing.paste(a)));gap(b,24);
        b.addView(text("使用令牌连接",18,INK,true));gap(b,8);
        EditText host=field(a.getString(R.string.host_hint),InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_URI);
        EditText secret=field(a.getString(R.string.token_hint),InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD);
        CheckBox control=new CheckBox(a); control.setText("使用控制令牌（可新建和发送）");control.setChecked(true);
        b.addView(host);gap(b,8);b.addView(secret);b.addView(control);gap(b,12);b.addView(action(a.getString(R.string.connect),false,()->a.manual(host.getText().toString(),secret.getText().toString().trim(),control.isChecked())));
        formStatus=text(message,14,MUTED,false);formStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);b.addView(formStatus);
    }
    void commandError(String message){if(warning!=null){warning.setText(message);warning.setVisibility(message.isEmpty()?View.GONE:View.VISIBLE);}}
    void formError(String message){formStatus.setText(message);}
    void workspace(boolean writable){
        paired=writable;shell(840);formStatus=null;
        LinearLayout header=box(false);pad(header,12,8);header.setGravity(Gravity.CENTER_VERTICAL);page.addView(header,MATCH,WRAP);
        header.addView(logo(48,true),dp(48),dp(48));gap(header,8);LinearLayout names=box(true);fill(header,names);
        title=text("Work",20,INK,true);single(title);names.addView(title);stream=text("",13,MUTED,false);stream.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);names.addView(stream);
        gap(header,8);header.addView(action("工作区",false,this::openDrawer));
        stage=new FrameLayout(a);fill(page,stage);turns=list();messages=new Items(false);turns.setAdapter(messages);stage.addView(turns,MATCH,MATCH);
        hero=box(true);hero.setGravity(Gravity.CENTER);pad(hero,18,4);stage.addView(hero,MATCH,MATCH);hero.addView(logo(56,false),dp(56),dp(56));gap(hero,10);
        heroTitle=text("",24,INK,true);heroHint=text("",15,MUTED,false);heroTitle.setGravity(17);heroHint.setGravity(17);hero.addView(heroTitle);gap(hero,4);hero.addView(heroHint);
        warning=text("",14,0xffffb38e,false);pad(warning,16,4);warning.setVisibility(View.GONE);warning.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);page.addView(warning);
        LinearLayout dock=box(true);pad(dock,12,8);page.addView(dock,MATCH,WRAP);LinearLayout card=box(true);card.setBackground(shape(PAPER,20,true));card.setElevation(dp(2));pad(card,12,6);dock.addView(card);
        draft=new EditText(a);draft.setTextSize(16);draft.setTextColor(INK);draft.setHintTextColor(MUTED);draft.setSaveEnabled(false);draft.setBackgroundColor(PAPER);draft.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE|InputType.TYPE_TEXT_FLAG_CAP_SENTENCES|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);draft.setMaxLines(4);draft.setMinHeight(dp(48));draft.setGravity(Gravity.TOP|Gravity.START);card.addView(draft,MATCH,WRAP);
        LinearLayout tools=box(false);tools.setGravity(Gravity.CENTER_VERTICAL);card.addView(tools);access=text(paired?"控制模式 · Work":"只读 · Work",13,MUTED,true);fill(tools,access);
        send=action("↑",true,()->{String s=draft.getText().toString().trim();if(s.length()>65536){draft.setError("最多 65536 个字符");return;}a.send(s);});send.setMinWidth(dp(48));send.setTextSize(21);send.setContentDescription("发送消息");tools.addView(send);
        draft.addTextChangedListener(new TextWatcher(){public void beforeTextChanged(CharSequence s,int st,int c,int af){}public void afterTextChanged(Editable s){buttons();}public void onTextChanged(CharSequence s,int st,int b,int c){}});
        sessions=new Items(true);selection(null);
    }
    private ListView list(){ListView list=new ListView(a);list.setDivider(null);list.setCacheColorHint(0);pad(list,12,4);list.setClipToPadding(false);return list;}
    void resetDraft(){if(draft!=null) draft.setText("");}
    void selection(String id){selected=id;loaded=false;resetDraft();messages.set(Collections.emptyList());title.setText(id==null?"Work":"会话");draft.setHint(!paired?"只读连接，无法发送":id==null?"描述一个新任务…":"继续对话…");renderEmpty();}
    private void renderEmpty(){
        boolean empty=messages.getCount()==0;
        turns.setVisibility(empty?View.GONE:View.VISIBLE);hero.setVisibility(empty?View.VISIBLE:View.GONE);
        heroTitle.setText(selected==null?"今天想做点什么？":!loaded?(ready?a.getString(R.string.loading):"等待连接"):"还没有消息");
        heroHint.setText(selected==null?(paired?"发送第一条消息开始任务，或在工作区继续会话。":"打开工作区，查看电脑上同步的会话。"):loaded?"会话消息将在这里显示。":"连接后将同步此会话。");
    }
    void snapshot(String heading,List<Item> index,List<Item> rows){
        loaded=true; title.setText(heading.isEmpty()?"未命名会话":heading);sessions.set(index);
        boolean tail=messages.getCount()==0 || !turns.canScrollVertically(1);
        messages.set(rows);renderEmpty();if(tail && !rows.isEmpty()) turns.setSelection(rows.size()-1);drawerCaption();
    }
    void state(String label,boolean live,boolean sending){ready=live;posting=sending;if(stream==null)return;
        stream.setText((live?"●  ":"○  ")+label);stream.setTextColor(live?LIVE:MUTED);buttons();renderEmpty();drawerCaption();}
    private void buttons(){boolean edit=paired && ready && !posting;draft.setEnabled(edit);if(newChat!=null){newChat.setEnabled(!paired || edit);newChat.setAlpha(newChat.isEnabled()?1f:0.42f);}boolean ok=edit && !draft.getText().toString().trim().isEmpty();send.setEnabled(ok);send.setAlpha(ok?1f:0.42f);}
    void clear(){if(messages==null)return;loaded=false;resetDraft();messages.set(Collections.emptyList());sessions.set(Collections.emptyList());title.setText(selected==null?"Work":"会话");renderEmpty();drawerCaption();}
    private void openDrawer(){
        if(drawer!=null)return;
        ((InputMethodManager)a.getSystemService(Viewer.INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(draft.getWindowToken(),0);root.requestFocus();
        drawer=new FrameLayout(a);drawer.setBackgroundColor(0x66303c4c);drawer.setOnClickListener(v->closeDrawer());root.addView(drawer,MATCH,MATCH);
        page.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        LinearLayout panel=box(true);panel.setBackgroundColor(BG);panel.setClickable(true);pad(panel,16,12);
        drawer.addView(panel,new FrameLayout.LayoutParams(Math.min(dp(360),Math.max(1,root.getWidth()-dp(32))),MATCH,Gravity.START));
        LinearLayout top=box(false);top.setGravity(Gravity.CENTER_VERTICAL);panel.addView(top);fill(top,text("工作区",22,INK,true));top.addView(action("关闭",false,this::closeDrawer));gap(panel,12);
        newChat=action(paired?"＋  新建对话":"Work 首页",true,()->{if(paired){closeDrawer();a.create();}else a.select(null);});panel.addView(newChat);buttons();gap(panel,14);
        // v1 publishes sessions, not project names or paths. Never infer projects from session titles.
        panel.addView(text("项目",15,INK,true));panel.addView(text("电脑未共享项目分组",13,MUTED,false));gap(panel,12);
        section=text("",15,INK,true);panel.addView(section);note=text("",13,MUTED,false);panel.addView(note);
        sessionList=list();pad(sessionList,0,2);sessionList.setAdapter(sessions);sessionList.setOnItemClickListener((p,v,pos,id)->a.select(sessions.getItem(pos).key));fill(panel,sessionList);
        panel.addView(action(a.getString(R.string.disconnect),false,a::disconnect));drawerCaption();
    }
    boolean closeDrawer(){if(drawer==null)return false;root.removeView(drawer);drawer=null;newChat=null;sessionList=null;note=null;section=null;page.setVisibility(View.VISIBLE);page.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);return true;}
    private void drawerCaption(){if(drawer==null)return;section.setText(a.getString(R.string.sessions,sessions.getCount()));note.setText(!ready?stream.getText():!loaded?a.getString(R.string.loading):sessions.getCount()==0?"暂无已同步会话":"");note.setVisibility(note.length()==0?View.GONE:View.VISIBLE);}

    private final class Items extends BaseAdapter {
        private List<Item> data=Collections.emptyList();private final boolean index;
        Items(boolean index){this.index=index;}
        void set(List<Item> rows){data=rows;notifyDataSetChanged();}
        public int getCount(){return data.size();}public Item getItem(int i){return data.get(i);}public long getItemId(int i){return i;}
        @Override public boolean isEnabled(int position){return index;}
        public View getView(int i,View reused,ViewGroup parent){
            Item it=getItem(i);boolean user=!index && "user".equals(it.key);
            LinearLayout outer=box(true);outer.setGravity(user?Gravity.END:Gravity.START);outer.setPadding(user?dp(32):0,dp(4),index||user?0:dp(18),dp(4));
            LinearLayout card=box(true);GradientDrawable bubble=shape(user || index && it.key.equals(selected)?TINT:PAPER,18,true);
            if(user){float r=dp(18),s=dp(5);bubble.setCornerRadii(new float[]{r,r,r,r,s,s,r,r});}if(user || index)card.setBackground(bubble);pad(card,15,11);outer.addView(card,index?MATCH:WRAP,WRAP);
            TextView label=text(index?(it.text.isEmpty()?"未命名会话":it.text):it.caption,index?16:13,index?INK:ACCENT,true);
            if(index)single(label);card.addView(label);gap(card,3);TextView content=text(index?it.caption:it.text,index?13:16,index?MUTED:INK,false);content.setLineSpacing(dp(2),1f);card.addView(content);return outer;
        }
    }
}
