package cn.zhanghe.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.Shader;
import android.net.Uri;
import android.os.Build;
import androidx.core.content.pm.ShortcutInfoCompat;
import androidx.core.content.pm.ShortcutManagerCompat;
import androidx.core.graphics.drawable.IconCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** 桌面相关：把小应用钉成桌面图标、添加桌面卡片、把卡片数据同步给原生缓存 */
@CapacitorPlugin(name = "HomeScreen")
public class HomeScreenPlugin extends Plugin {

    /** 页面把最新的卡片数据和登录信息交给原生，供卡片显示和后台刷新 */
    @PluginMethod
    public void syncWidgets(PluginCall call) {
        String apps = call.getArray("apps") == null ? "[]" : call.getArray("apps").toString();
        PocketWidgetProvider.prefs(getContext()).edit()
            .putString("apps", apps)
            .putString("api", call.getString("api"))
            .putString("session", call.getString("session"))
            .apply();
        PocketWidgetProvider.updateAll(getContext());
        call.resolve();
    }

    /** 退出登录时清掉卡片缓存和登录信息 */
    @PluginMethod
    public void clearWidgets(PluginCall call) {
        PocketWidgetProvider.prefs(getContext()).edit().remove("apps").remove("session").apply();
        PocketWidgetProvider.updateAll(getContext());
        call.resolve();
    }

    /** 把小应用钉到桌面，成为独立图标 */
    @PluginMethod
    public void pinShortcut(PluginCall call) {
        Context ctx = getContext();
        String id = call.getString("id"), name = call.getString("name"), icon = call.getString("icon", "✨");
        if (id == null || name == null) { call.reject("缺少小应用信息"); return; }
        if (!ShortcutManagerCompat.isRequestPinShortcutSupported(ctx)) {
            call.reject("当前桌面不支持添加快捷图标");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse("zhanghe://app/" + id), ctx, MainActivity.class);
        ShortcutInfoCompat info = new ShortcutInfoCompat.Builder(ctx, "app-" + id)
            .setShortLabel(name)
            .setIcon(IconCompat.createWithBitmap(emojiIcon(icon, id)))
            .setIntent(intent)
            .build();
        // 添加成功时系统会回调 PinResultReceiver，用来判断桌面是否真的加上了
        Intent cb = new Intent(ctx, PinResultReceiver.class).putExtra("kind", "shortcut");
        PendingIntent success = PendingIntent.getBroadcast(ctx, ("s" + id).hashCode(), cb, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        JSObject r = new JSObject();
        r.put("requested", ShortcutManagerCompat.requestPinShortcut(ctx, info, success.getIntentSender()));
        call.resolve(r);
    }

    /** 最近一次添加成功的时间（毫秒），页面据此判断一键添加有没有被桌面拦下 */
    @PluginMethod
    public void lastPinResult(PluginCall call) {
        JSObject r = new JSObject();
        r.put("shortcutAt", PocketWidgetProvider.prefs(getContext()).getLong("pinned_shortcut_at", 0));
        r.put("widgetAt", PocketWidgetProvider.prefs(getContext()).getLong("pinned_widget_at", 0));
        call.resolve(r);
    }

    /** 打开掌盒的系统应用详情页（权限设置都在这里） */
    /** 用系统浏览器打开外部网页（容器已校验只放行 http/https，并已请用户确认） */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) { call.reject("只能打开 http/https 链接"); return; }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addCategory(Intent.CATEGORY_BROWSABLE);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("没有可以打开网页的浏览器");
        }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Intent i = new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getContext().getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(i);
        call.resolve();
    }

    /** 桌面图标添加成功的回调 */
    public static class PinResultReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            PocketWidgetProvider.prefs(ctx).edit().putLong("pinned_shortcut_at", System.currentTimeMillis()).apply();
        }
    }

    /** 请求桌面添加一张卡片，添加成功后由 PinWidgetReceiver 绑定到这个小应用 */
    @PluginMethod
    public void pinWidget(PluginCall call) {
        Context ctx = getContext();
        String id = call.getString("id");
        if (id == null) { call.reject("缺少小应用信息"); return; }
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        JSObject r = new JSObject();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || !mgr.isRequestPinAppWidgetSupported()) {
            r.put("supported", false);
            call.resolve(r);
            return;
        }
        Intent cb = new Intent(ctx, PinWidgetReceiver.class).putExtra("appId", id);
        PendingIntent success = PendingIntent.getBroadcast(ctx, id.hashCode(), cb, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
        Class<?> provider = Boolean.TRUE.equals(call.getBoolean("large", false)) ? PocketWidgetLargeProvider.class : PocketWidgetProvider.class;
        r.put("supported", mgr.requestPinAppWidget(new ComponentName(ctx, provider), null, success));
        call.resolve(r);
    }

    /** 用小应用的 emoji 和与容器桌面一致的渐变色画图标 */
    private Bitmap emojiIcon(String emoji, String id) {
        int size = 192;
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas c = new Canvas(bmp);
        int hue = 7;
        for (char ch : id.toCharArray()) hue = (hue * 31 + ch) % 360;
        int c1 = Color.HSVToColor(new float[] { hue, 0.45f, 0.95f });
        int c2 = Color.HSVToColor(new float[] { (hue + 35) % 360, 0.6f, 0.85f });
        Paint bg = new Paint(Paint.ANTI_ALIAS_FLAG);
        bg.setShader(new LinearGradient(0, 0, size, size, c1, c2, Shader.TileMode.CLAMP));
        c.drawRect(0, 0, size, size, bg);
        Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
        text.setTextSize(size * 0.5f);
        text.setTextAlign(Paint.Align.CENTER);
        Rect b = new Rect();
        text.getTextBounds(emoji, 0, emoji.length(), b);
        c.drawText(emoji, size / 2f, size / 2f - b.exactCenterY(), text);
        return bmp;
    }

    /** requestPinAppWidget 成功后的回调：把新卡片绑定到对应小应用 */
    public static class PinWidgetReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            int widgetId = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
            String appId = intent.getStringExtra("appId");
            if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID || appId == null) return;
            PocketWidgetProvider.prefs(ctx).edit().putLong("pinned_widget_at", System.currentTimeMillis()).apply();
            PocketWidgetProvider.bindWidget(ctx, widgetId, appId);
            PocketWidgetProvider.render(ctx, AppWidgetManager.getInstance(ctx), widgetId);
        }
    }
}
