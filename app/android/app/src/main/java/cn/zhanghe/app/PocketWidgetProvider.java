package cn.zhanghe.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 掌盒桌面卡片：显示某个小应用的数字 / 进度 / 列表。
 * 数据由掌盒 App 同步到本地缓存；App 没开时，系统每 30 分钟触发一次 onUpdate，从服务器拉最新数据。
 */
public class PocketWidgetProvider extends AppWidgetProvider {

    static final String PREFS = "pb_widgets";
    private static final int[] ITEM_IDS = { R.id.w_item1, R.id.w_item2, R.id.w_item3, R.id.w_item4, R.id.w_item5, R.id.w_item6,
            R.id.w_item7, R.id.w_item8, R.id.w_item9, R.id.w_item10, R.id.w_item11, R.id.w_item12 };
    private static final Class<?>[] PROVIDERS = { PocketWidgetProvider.class, PocketWidgetLargeProvider.class };

    static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** 缓存的小应用列表：[{id, name, icon, widget}] */
    static JSONArray cachedApps(Context ctx) {
        try {
            return new JSONArray(prefs(ctx).getString("apps", "[]"));
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    static JSONObject findApp(Context ctx, String appId) {
        JSONArray apps = cachedApps(ctx);
        for (int i = 0; i < apps.length(); i++) {
            JSONObject a = apps.optJSONObject(i);
            if (a != null && appId.equals(a.optString("id"))) return a;
        }
        return null;
    }

    static void bindWidget(Context ctx, int widgetId, String appId) {
        prefs(ctx).edit().putString("w_" + widgetId, appId).apply();
    }

    static void updateAll(Context ctx) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(ctx);
        for (Class<?> p : PROVIDERS)
            for (int id : mgr.getAppWidgetIds(new ComponentName(ctx, p))) render(ctx, mgr, id);
    }

    static PendingIntent openIntent(Context ctx, String appId, int widgetId) {
        Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(appId == null ? "zhanghe://home" : "zhanghe://app/" + appId), ctx, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(ctx, widgetId, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void render(Context ctx, AppWidgetManager mgr, int widgetId) {
        String appId = prefs(ctx).getString("w_" + widgetId, null);
        JSONObject app = appId == null ? null : findApp(ctx, appId);
        JSONObject w = app == null ? null : app.optJSONObject("widget");
        RemoteViews v;

        if (w == null) {
            v = new RemoteViews(ctx.getPackageName(), R.layout.widget_empty);
            v.setTextViewText(R.id.w_header, appId == null ? "点击打开掌盒" : "打开掌盒同步卡片");
        } else {
            String title = w.optString("title");
            String header = app.optString("icon") + " " + (title.isEmpty() ? app.optString("name") : title);
            String unit = w.optString("unit");
            switch (w.optString("type")) {
                case "progress": {
                    v = new RemoteViews(ctx.getPackageName(), R.layout.widget_progress);
                    double value = w.optDouble("value", 0), max = w.optDouble("max", 100);
                    v.setTextViewText(R.id.w_value, fmt(value) + " / " + fmt(max) + (unit.isEmpty() ? "" : " " + unit));
                    v.setProgressBar(R.id.w_bar, 1000, (int) Math.min(1000, Math.round(value / max * 1000)), false);
                    v.setTextViewText(R.id.w_sub, w.optString("sub", Math.round(Math.min(value / max, 9.99) * 100) + "%"));
                    break;
                }
                case "list": {
                    v = new RemoteViews(ctx.getPackageName(), R.layout.widget_list);
                    JSONArray items = w.optJSONArray("items");
                    int n = items == null ? 0 : items.length();
                    String style = w.optString("style", "todo"), sub = w.optString("sub");
                    // 按卡片实际大小决定显示几条、每条几行：宽卡片优先每条两行，放不下全部时退回一行
                    int[] size = sizeDp(mgr, widgetId);
                    int avail = size[1] - 28 - 20 - 24;
                    int lines = size[0] >= 200 && avail / 47 >= n ? 2 : 1;
                    int fit = Math.max(1, avail / (lines == 2 ? 47 : 26));
                    int shown = Math.min(n, Math.min(fit, ITEM_IDS.length));
                    for (int i = 0; i < ITEM_IDS.length; i++) {
                        JSONObject it = i < shown ? items.optJSONObject(i) : null;
                        if (it == null) { v.setViewVisibility(ITEM_IDS[i], View.GONE); continue; }
                        String mark = "number".equals(style) ? (i + 1) + ".  " : "bullet".equals(style) ? "•  " : it.optBoolean("done") ? "✓  " : "○  ";
                        v.setViewVisibility(ITEM_IDS[i], View.VISIBLE);
                        v.setInt(ITEM_IDS[i], "setMaxLines", lines);
                        v.setTextViewText(ITEM_IDS[i], mark + it.optString("text"));
                    }
                    String foot = n == 0 ? "暂无内容" : shown < n ? (sub.isEmpty() ? "" : sub + " · ") + "还有 " + (n - shown) + " 条，点开查看" : sub;
                    v.setViewVisibility(R.id.w_sub, foot.isEmpty() ? View.GONE : View.VISIBLE);
                    v.setTextViewText(R.id.w_sub, foot);
                    break;
                }
                default: {
                    v = new RemoteViews(ctx.getPackageName(), R.layout.widget_number);
                    v.setTextViewText(R.id.w_value, w.optString("value", "—"));
                    v.setTextViewText(R.id.w_unit, unit);
                    v.setTextViewText(R.id.w_sub, w.optString("sub"));
                }
            }
            v.setTextViewText(R.id.w_header, header);
        }
        v.setOnClickPendingIntent(R.id.w_root, openIntent(ctx, appId, widgetId));
        mgr.updateAppWidget(widgetId, v);
    }

    /** 卡片当前大小（dp）：{宽, 高}。竖屏取最小宽、最大高；系统没给尺寸时按卡片类型估算 */
    private static int[] sizeDp(AppWidgetManager mgr, int widgetId) {
        Bundle o = mgr.getAppWidgetOptions(widgetId);
        int w = o == null ? 0 : o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
        int h = o == null ? 0 : o.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
        if (h <= 0 && o != null) h = o.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT);
        boolean large = false;
        android.appwidget.AppWidgetProviderInfo info = mgr.getAppWidgetInfo(widgetId);
        if (info != null && info.provider != null) large = info.provider.getClassName().endsWith("LargeProvider");
        if (w <= 0) w = large ? 300 : 150;
        if (h <= 0) h = large ? 300 : 150;
        return new int[] { w, h };
    }

    @Override
    public void onAppWidgetOptionsChanged(Context ctx, AppWidgetManager mgr, int widgetId, Bundle newOptions) {
        render(ctx, mgr, widgetId); // 用户拉伸卡片后按新尺寸重排
    }

    private static String fmt(double d) {
        return d == Math.rint(d) ? String.valueOf((long) d) : String.format("%.1f", d);
    }

    @Override
    public void onUpdate(Context ctx, AppWidgetManager mgr, int[] ids) {
        for (int id : ids) render(ctx, mgr, id);
        // 后台从服务器拉最新数据（需要已登录）
        String api = prefs(ctx).getString("api", null), session = prefs(ctx).getString("session", null);
        if (api == null || session == null) return;
        PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(api + "/api/widgets").openConnection();
                c.setConnectTimeout(10000);
                c.setReadTimeout(10000);
                c.setRequestProperty("x-pb-session", session);
                if (c.getResponseCode() == 200) {
                    try (InputStream in = c.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                        String body = new String(out.toByteArray(), StandardCharsets.UTF_8);
                        new JSONArray(body); // 确认是合法 JSON 再写缓存
                        prefs(ctx).edit().putString("apps", body).apply();
                        for (int id : ids) render(ctx, mgr, id);
                    }
                }
                c.disconnect();
            } catch (Exception ignored) {
                // 网络不通时保留缓存内容
            } finally {
                pending.finish();
            }
        }).start();
    }

    @Override
    public void onDeleted(Context ctx, int[] ids) {
        SharedPreferences.Editor e = prefs(ctx).edit();
        for (int id : ids) e.remove("w_" + id);
        e.apply();
    }
}
