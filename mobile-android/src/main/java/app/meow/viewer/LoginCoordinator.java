package app.meow.viewer;

import android.os.Handler;
import android.os.Looper;
import android.net.Uri;
import org.json.JSONObject;
import java.net.SocketTimeoutException;

/** Retained across configuration changes. Only the worker touches the network. */
final class LoginCoordinator {
    interface Ui {
        void open(Uri authorize);
        void message(String message);
        void complete(JSONObject token);
    }
    private final Handler main = new Handler(Looper.getMainLooper());
    private Ui ui;
    private Attempt active;
    private JSONObject result;
    private String message;
    private Uri launch;

    private static final class Attempt {
        private Lingxi.Login listener;
        private boolean cancelled;
        synchronized boolean install(Lingxi.Login login) {
            if (cancelled) return false;
            listener = login;
            return true;
        }
        synchronized void stop() {
            cancelled = true;
            if (listener != null) listener.close();
        }
    }
    boolean pending() { return active != null || result != null; }
    void attach(Ui target) { ui = target; deliver(); }
    void detach() { ui = null; }
    private void deliver() {
        if (ui == null) return;
        if (message != null) ui.message(message);
        if (result != null) {
            JSONObject value = result; result = null; message = null;
            ui.complete(value);
        } else if (launch != null) {
            Uri value = launch; launch = null;
            try { ui.open(value); } catch (RuntimeException e) { stop("无法打开浏览器，请安装浏览器后重新登录"); }
        }
    }
    void interruptedReturn() {
        if (!pending() && message == null) stop("没有进行中的登录，请点击浏览器登录重新授权");
    }
    void stop(String reason) {
        if (active != null) active.stop();
        active = null; launch = null; result = null; message = reason; deliver();
    }
    void start() {
        if (pending()) return;
        Attempt attempt = active = new Attempt();
        message = "正在准备登录…"; deliver();
        new Thread(() -> {
            try (Lingxi.Login login = new Lingxi.Login()) {
                if (!attempt.install(login)) return;
                main.post(() -> {
                    if (active != attempt) return;
                    launch = login.authorize;
                    message = "请在 5 分钟内完成浏览器授权；再次点击登录可取消。"; deliver();
                });
                JSONObject token = login.finish();
                main.post(() -> {
                    if (active != attempt) return;
                    active = null; launch = null; message = null; result = token; deliver();
                });
            } catch (Exception e) {
                String failure = e instanceof LoginCallback.Denied ? "授权被拒绝，可重新登录" : e instanceof SocketTimeoutException ? "登录已超时，请重新登录" : "登录未完成，请检查网络和客户端登记后重新登录";
                main.post(() -> { if (active == attempt) stop(failure); });
            }
        }, "lingxi-login").start();
    }
}
