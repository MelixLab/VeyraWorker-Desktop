package app.meow.viewer;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowManager;
import android.widget.Toast;
import com.google.zxing.BarcodeFormat;
import com.journeyapps.barcodescanner.CameraPreview;
import com.journeyapps.barcodescanner.DecoratedBarcodeView;
import com.journeyapps.barcodescanner.DefaultDecoderFactory;
import java.util.Collections;

/** Local camera capture only. Viewer presents the normal pairing review after capture. */
public final class ScannerActivity extends Activity {
    static final int CAMERA_UNAVAILABLE = RESULT_FIRST_USER;
    private static final int CAMERA_REQUEST = 1;
    private DecoratedBarcodeView scanner;
    private boolean requested, resumed, running;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        requested = state != null && state.getBoolean("requested");
        scanner = new DecoratedBarcodeView(this);
        scanner.setDecoderFactory(new DefaultDecoderFactory(Collections.singleton(BarcodeFormat.QR_CODE)));
        scanner.setStatusText("将电脑上的配对二维码放入框内");
        setContentView(scanner);
        scanner.getBarcodeView().addStateListener(new CameraPreview.StateListener() {
            public void previewSized() {}
            public void previewStarted() {}
            public void previewStopped() {}
            public void cameraClosed() {}
            public void cameraError(Exception ignored) { if (resumed) unavailable(); }
        });
        scanner.decodeContinuous(result -> {
            if (!resumed || isFinishing()) return;
            String text = result.getText();
            if (text == null || !text.startsWith("veyrapair://pair?")) {
                scanner.setStatusText("不是电脑配对码，请扫描电脑上的配对二维码");
                return;
            }
            setResult(RESULT_OK, new Intent().setData(Uri.parse(text)));
            finish();
        });
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean("requested", requested);
    }
    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startCamera();
        else if (!requested) {
            requested = true;
            requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_REQUEST);
        }
    }
    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != CAMERA_REQUEST) return;
        if (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED) unavailable();
        else startCamera();
    }
    private void startCamera() {
        if (!resumed || running || isFinishing()) return;
        running = true;
        scanner.resume();
    }
    private void unavailable() {
        if (isFinishing()) return;
        Toast.makeText(this, "无法使用相机，请粘贴配对链接", Toast.LENGTH_LONG).show();
        setResult(CAMERA_UNAVAILABLE);
        finish();
    }
    @Override protected void onPause() {
        resumed = false;
        if (running) scanner.pause();
        running = false;
        super.onPause();
    }
}
