package app.meow.viewer;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;

/** Exported router: never forward extras, flags, grants or a WebView URL. */
public final class Home extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        Intent next = new Intent(this, WebHome.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Uri u = getIntent().getData();
        if (Intent.ACTION_VIEW.equals(getIntent().getAction()) && u != null &&
            (LoginCallback.RETURN.equals(u.toString()) || ("veyrapair".equals(u.getScheme()) && "pair".equals(u.getEncodedAuthority())))) next.setData(u);
        startActivity(next);
        finish();
    }
}
