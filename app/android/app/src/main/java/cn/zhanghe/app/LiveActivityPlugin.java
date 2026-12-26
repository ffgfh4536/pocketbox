package cn.zhanghe.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 常驻倒计时通知（“胶囊”）：番茄钟这类倒计时常驻在通知栏，时间由系统自己走，App 关掉也照常显示。
 * 安卓 16 起会申请“实时更新”样式，支持的系统上会显示成状态栏里的小胶囊；到点后通知自动消失。
 */
@CapacitorPlugin(name = "LiveActivity")
public class LiveActivityPlugin extends Plugin {

    private static final String CHANNEL = "pb_live";

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = getContext().getSystemService(NotificationManager.class);
        if (nm.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL, "进行中的倒计时", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("番茄钟等小应用正在进行的倒计时");
        ch.setSound(null, null);
        ch.enableVibration(false);
        nm.createNotificationChannel(ch);
    }

    @PluginMethod
    public void start(PluginCall call) {
        Context ctx = getContext();
        String title = call.getString("title", "");
        String text = call.getString("text", "");
        String appId = call.getString("appId");
        Long endAt = call.getLong("endAt");
        long now = System.currentTimeMillis();
        if (title.isEmpty() || endAt == null || endAt <= now || endAt > now + 24L * 3600 * 1000) {
            call.reject("需要标题，结束时间要在 24 小时以内");
            return;
        }
        if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) {
            call.reject("没有通知权限，可在系统设置里开启");
            return;
        }
        ensureChannel();
        int id = call.getInt("id", (int) (now % Integer.MAX_VALUE));

        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(appId == null ? "zhanghe://home" : "zhanghe://app/" + appId), ctx, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, id, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_pb)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setWhen(endAt)
            .setShowWhen(true)
            .setTimeoutAfter(endAt - now + 1500)
            .setContentIntent(pi);
        // 安卓 16「实时更新」：请求提升为常驻胶囊（不支持的系统会忽略）
        b.getExtras().putBoolean("android.requestPromotedOngoing", true);

        NotificationManagerCompat.from(ctx).notify(id, b.build());
        JSObject r = new JSObject();
        r.put("id", id);
        call.resolve(r);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Integer id = call.getInt("id");
        if (id != null) NotificationManagerCompat.from(getContext()).cancel(id);
        call.resolve();
    }
}
