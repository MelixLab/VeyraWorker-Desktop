package app.meow.viewer;

import android.app.Activity;
import android.content.Intent;

abstract class PairActivity extends Activity {
    abstract void connected(Pairing p);
    void scanPairingCode() { startActivityForResult(new Intent(this, ScannerActivity.class), 101); }
    @Override protected void onActivityResult(int request,int result,Intent data) {
        super.onActivityResult(request,result,data);
        if(request!=101)return;
        if(result==RESULT_OK && data!=null && data.getData()!=null) Pairing.review(this,data.getData());
        else if(result==ScannerActivity.CAMERA_UNAVAILABLE) Pairing.paste(this);
    }
}