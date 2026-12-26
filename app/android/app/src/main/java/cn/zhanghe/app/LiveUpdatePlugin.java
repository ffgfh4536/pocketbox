package cn.zhanghe.app;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 界面热更新：从服务器下载新版界面（zip），校验后解压到 files/ui/<版本>/，下次打开 App 时生效。
 * 借用 Capacitor 自带的机制：启动时从 CapWebViewSettings.serverBasePath 指定的文件夹加载界面；
 * 安装新的安装包后 Capacitor 会自动清空它，回到包里自带的界面。
 * 防变砖：新界面启动后必须调用 confirm()；如果某次启动没确认，下次启动直接退回包里的界面。
 */
@CapacitorPlugin(name = "LiveUpdate")
public class LiveUpdatePlugin extends Plugin {

    static final String PREFS = "pb_ui";

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static SharedPreferences capPrefs(Context ctx) {
        return ctx.getSharedPreferences(com.getcapacitor.plugin.WebView.WEBVIEW_PREFS_NAME, Activity.MODE_PRIVATE);
    }

    /** 在 MainActivity 创建 WebView 之前调用：上次启动新界面没有确认成功，就退回包里自带的界面 */
    static void guardBeforeStart(Context ctx) {
        SharedPreferences p = prefs(ctx);
        String pending = p.getString("pending", null);
        if (pending == null) return;
        if (p.getBoolean("pending_started", false)) {
            capPrefs(ctx).edit().putString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, "").apply();
            p.edit().remove("pending").remove("pending_started").putString("bad", pending).apply();
        } else {
            p.edit().putBoolean("pending_started", true).apply();
        }
    }

    /** 下载并安装新界面，下次打开生效 */
    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url"), sha256 = call.getString("sha256"), version = call.getString("version");
        if (url == null || version == null || !version.matches("\\d+")) { call.reject("参数无效"); return; }
        new Thread(() -> {
            File zip = new File(getContext().getCacheDir(), "ui-" + version + ".zip");
            File target = new File(getContext().getFilesDir(), "ui/" + version);
            try {
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000);
                if (c.getResponseCode() != 200) throw new IOException("下载失败（HTTP " + c.getResponseCode() + "）");
                try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(zip)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); md.update(buf, 0, n); }
                } finally {
                    c.disconnect();
                }
                StringBuilder hex = new StringBuilder();
                for (byte b : md.digest()) hex.append(String.format("%02x", b));
                if (sha256 == null || !sha256.equalsIgnoreCase(hex.toString())) throw new IOException("界面包校验失败");

                deleteRecursive(target);
                if (!target.mkdirs()) throw new IOException("无法创建界面目录");
                String root = target.getCanonicalPath() + File.separator;
                try (ZipInputStream zin = new ZipInputStream(new java.io.FileInputStream(zip))) {
                    ZipEntry e;
                    byte[] buf = new byte[64 * 1024];
                    while ((e = zin.getNextEntry()) != null) {
                        File f = new File(target, e.getName());
                        // 防止压缩包里的路径跳出目标目录
                        if (!f.getCanonicalPath().startsWith(root)) throw new IOException("界面包内容不合法");
                        if (e.isDirectory()) { f.mkdirs(); continue; }
                        File parent = f.getParentFile();
                        if (parent != null) parent.mkdirs();
                        try (OutputStream out = new FileOutputStream(f)) {
                            int n;
                            while ((n = zin.read(buf)) > 0) out.write(buf, 0, n);
                        }
                    }
                }
                if (!new File(target, "index.html").exists()) throw new IOException("界面包缺少 index.html");

                capPrefs(getContext()).edit().putString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, target.getAbsolutePath()).apply();
                prefs(getContext()).edit().putString("pending", version).putBoolean("pending_started", false).apply();
                call.resolve();
            } catch (Exception ex) {
                deleteRecursive(target);
                call.reject(ex.getMessage() != null ? ex.getMessage() : "界面更新失败");
            } finally {
                zip.delete();
            }
        }).start();
    }

    /** 新界面启动成功后调用：确认这个版本可用，并清理其他旧版本 */
    @PluginMethod
    public void confirm(PluginCall call) {
        SharedPreferences p = prefs(getContext());
        String pending = p.getString("pending", null);
        String current = currentPath();
        if (pending != null && current.endsWith(File.separator + pending)) {
            p.edit().remove("pending").remove("pending_started").putString("confirmed", pending).apply();
        } else if (pending != null) {
            // 待生效的界面没被加载（例如刚装了新安装包，Capacitor 已回到包里的界面），作废这次待生效，不算坏版本
            p.edit().remove("pending").remove("pending_started").apply();
        }
        File[] dirs = new File(getContext().getFilesDir(), "ui").listFiles();
        if (dirs != null) for (File d : dirs) {
            String keep = p.getString("pending", null);
            if (!d.getAbsolutePath().equals(current) && (keep == null || !d.getName().equals(keep))) deleteRecursive(d);
        }
        call.resolve();
    }

    /** 坏掉被回退过的版本号，页面据此不再重复下载 */
    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = new JSObject();
        r.put("bad", prefs(getContext()).getString("bad", null));
        r.put("pending", prefs(getContext()).getString("pending", null));
        r.put("path", currentPath());
        call.resolve(r);
    }

    private String currentPath() {
        String p = capPrefs(getContext()).getString(com.getcapacitor.plugin.WebView.CAP_SERVER_PATH, "");
        return p == null ? "" : p;
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        f.delete();
    }
}
