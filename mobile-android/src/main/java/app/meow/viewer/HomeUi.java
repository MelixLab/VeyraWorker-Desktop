package app.meow.viewer;

import android.app.*;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.*;
import android.os.Build;
import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.widget.*;
import java.util.List;

/** Native counterparts of desktop/src/theme/tokens.css and the pinned Work composer. */
final class HomeUi {
    private static final int CHROME=0xff0a0a0a, CANVAS=0xff0d0d0d, PANEL=0xff131313,
        INPUT=0xff1c1c1c, USER=0xff292929, FG=0xfff5f5f5, MUTED=0xffa2a2a2, LINE=0x29ffffff;
    final Activity host;
    final LinearLayout root, bar, feed, footer;
    final ScrollView scroll;
    final TextView status;
    EditText input;
    private TextView picker, submit;
    private View welcome, pending;
    private boolean ready, busy;
    private String selected="";

    HomeUi(Activity host, boolean signedIn, Runnable switchMode) {
        this.host=host;
        root=column(); root.setBackgroundColor(CANVAS); root.setFocusableInTouchMode(true);
        if(Build.VERSION.SDK_INT>=26) root.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        host.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        bar=new LinearLayout(host); pad(bar,16,4); bar.setGravity(Gravity.CENTER_VERTICAL);bar.setBackgroundColor(CHROME);root.addView(bar,-1,-2);
        bar.addView(logo(),dp(32),dp(32));
        TextView title=text("Work",20,FG);bold(title);pad(title,8,0);bar.addView(title,flex());
        bar.addView(action(signedIn?"凌汐账号  ▾":"账号 / 设备  ▾",false,switchMode));
        scroll=new ScrollView(host);scroll.setFillViewport(true);root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));
        feed=column(); pad(feed,18,12); scroll.addView(feed);
        scroll.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            if(ob>0 && b-t<ob-ot && scroll.getScrollY()+ob-ot>=feed.getHeight()-dp(12))bottom();
        });
        footer=column();pad(footer,14,6);root.addView(footer,-1,-2);
        status=text("",13,MUTED);status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);pad(status,6,3);footer.addView(status);
        host.setContentView(root);
    }
    private int dp(int n){return Math.round(host.getResources().getDisplayMetrics().density*n);}
    private LinearLayout column(){LinearLayout v=new LinearLayout(host);v.setOrientation(LinearLayout.VERTICAL);return v;}
    private LinearLayout.LayoutParams flex(){return new LinearLayout.LayoutParams(0,-2,1);}
    private void pad(View v,int x,int y){v.setPadding(dp(x),dp(y),dp(x),dp(y));}
    private TextView text(String value,int sp,int color){TextView v=new TextView(host);v.setText(value);v.setTextSize(sp);v.setTextColor(color);return v;}
    private void bold(TextView v){v.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));}
    private GradientDrawable surface(int color,int radius){GradientDrawable d=new GradientDrawable();d.setColor(color);d.setCornerRadius(dp(radius));d.setStroke(dp(1),LINE);return d;}
    private ImageView logo(){ImageView image=new ImageView(host);image.setImageResource(R.drawable.work_logo);return image;}
    private TextView action(String label,boolean primary,Runnable click){
        Button v=new Button(host,null,0);v.setMinWidth(0);v.setMinimumWidth(0);v.setMinHeight(dp(48));v.setSingleLine();v.setEllipsize(TextUtils.TruncateAt.END);v.setTextSize(14);v.setAllCaps(false);v.setText(label);v.setTextColor(primary?CHROME:FG);pad(v,12,0);
        v.setBackground(new RippleDrawable(ColorStateList.valueOf(0x44888888),surface(primary?FG:PANEL,24),null));v.setOnClickListener(w->click.run());return v;
    }
    void welcome(boolean signedIn,Runnable login){
        feed.removeAllViews();pending=null;feed.setGravity(Gravity.CENTER);LinearLayout card=column();welcome=card;card.setGravity(Gravity.CENTER);pad(card,12,16);feed.addView(card,-1,-2);
        card.addView(logo(),dp(58),dp(58));TextView title=text(signedIn?"开始新对话":"欢迎使用 Work",24,FG);bold(title);pad(title,0,10);card.addView(title);
        TextView sub=text(signedIn?"选择模型，写下你的第一个问题。":"登录凌汐，在手机上独立对话，无需连接电脑。",15,MUTED);sub.setGravity(Gravity.CENTER);card.addView(sub);
        if(!signedIn){LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-2,-2);p.topMargin=dp(18);card.addView(action("浏览器登录",true,login),p);}
    }
    void composer(Runnable choose,Runnable send){
        LinearLayout box=column();box.setBackground(surface(INPUT,26));pad(box,9,5);footer.addView(box,-1,-2);
        input=new EditText(host);input.setBackgroundColor(0);pad(input,6,5);input.setTextColor(FG);input.setHintTextColor(MUTED);input.setTextSize(16);input.setSaveEnabled(false);input.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_MULTI_LINE|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);input.setMaxLines(3);input.setHint("输入消息…");input.setImeOptions(EditorInfo.IME_ACTION_SEND|EditorInfo.IME_FLAG_NO_EXTRACT_UI);box.addView(input,-1,-2);
        LinearLayout row=new LinearLayout(host);row.setGravity(Gravity.CENTER_VERTICAL);box.addView(row,-1,-2);
        picker=action("选择模型  ▾",false,choose);row.addView(picker,flex());View gap=new View(host);row.addView(gap,dp(8),1);submit=action("↑",true,send);submit.setContentDescription("发送到云端，可能消耗额度");submit.setTextSize(20);row.addView(submit,dp(48),-2);
        input.setOnEditorActionListener((v,id,event)->{if(id!=EditorInfo.IME_ACTION_SEND)return false;if(submit.isEnabled())send.run();return true;});
        input.addTextChangedListener(new TextWatcher(){public void beforeTextChanged(CharSequence s,int start,int count,int after){}public void afterTextChanged(Editable e){}public void onTextChanged(CharSequence s,int start,int before,int count){controls();}});controls();
    }
    void state(boolean loading,boolean sending,boolean hasModel){busy=sending;ready=hasModel&&!loading;input.setEnabled(!sending);picker.setEnabled(!loading&&!sending);picker.setText(loading?"读取模型…":hasModel?selected+"  ▾":"选择模型 / 刷新  ▾");controls();}
    private void controls(){boolean enabled=ready&&!busy&&input.getText().toString().trim().length()>0;submit.setEnabled(enabled);submit.setAlpha(enabled?1f:.35f);}
    String model(){return selected;}
    void select(String id){selected=id;picker.setText(id+"  ▾");}
    void choose(List<String> ids,Runnable reload){
        String[] options=ids.toArray(new String[0]);AlertDialog.Builder b=new AlertDialog.Builder(host).setTitle("云端对话模型").setNeutralButton("刷新模型",(d,n)->reload.run()).setNegativeButton("关闭",null);
        if(options.length==0)b.setMessage("暂无可用模型");else b.setSingleChoiceItems(options,ids.indexOf(selected),(d,n)->{select(options[n]);d.dismiss();});b.show();
    }
    void bubble(boolean user,String who,String message,boolean provisional){
        if(welcome!=null){feed.removeView(welcome);welcome=null;}feed.setGravity(Gravity.TOP);
        LinearLayout item=column();LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-2,-2);p.gravity=user?Gravity.END:Gravity.START;p.topMargin=dp(8);if(user)p.leftMargin=dp(34);else p.rightMargin=dp(18);feed.addView(item,p);
        TextView by=text(who,12,MUTED);item.setGravity(p.gravity);item.addView(by);TextView body=text(message,16,FG);body.setTextIsSelectable(true);pad(body,14,10);body.setBackground(surface(user?USER:PANEL,17));item.addView(body);if(provisional)pending=item;
    }
    void discardPending(){if(pending!=null)feed.removeView(pending);pending=null;}
    boolean atBottom(){return !scroll.canScrollVertically(1);}
    void bottom(){scroll.post(()->scroll.scrollTo(0,feed.getHeight()));}
}
