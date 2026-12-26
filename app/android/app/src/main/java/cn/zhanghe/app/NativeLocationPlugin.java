package cn.zhanghe.app;

import android.Manifest;
import android.content.Context;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.core.location.LocationManagerCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.List;

/**
 * 大致定位：用安卓系统自带的定位服务，不依赖谷歌服务（国内大多数手机没有谷歌服务）。
 * 只申请大致位置权限（ACCESS_COARSE_LOCATION）。
 */
@CapacitorPlugin(
    name = "NativeLocation",
    permissions = { @Permission(alias = "location", strings = { Manifest.permission.ACCESS_COARSE_LOCATION }) }
)
public class NativeLocationPlugin extends Plugin {

    private static final long MAX_CACHE_AGE_MS = 2 * 60 * 1000;
    private static final long TIMEOUT_MS = 15000;

    @PluginMethod
    public void getCurrentPosition(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestPermissionForAlias("location", call, "afterPermission");
            return;
        }
        locate(call);
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        if (getPermissionState("location") == PermissionState.GRANTED) locate(call);
        else call.reject("没有定位权限，可在系统设置 → 应用 → 掌盒 → 权限里开启", "PERMISSION_DENIED");
    }

    private void locate(PluginCall call) {
        LocationManager lm = (LocationManager) getContext().getSystemService(Context.LOCATION_SERVICE);
        if (lm == null || !LocationManagerCompat.isLocationEnabled(lm)) {
            call.reject("手机的定位服务没有打开，请在下拉菜单里打开「位置信息」后重试", "LOCATION_DISABLED");
            return;
        }

        List<String> providers = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && lm.isProviderEnabled(LocationManager.FUSED_PROVIDER)) providers.add(LocationManager.FUSED_PROVIDER);
        if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) providers.add(LocationManager.NETWORK_PROVIDER);

        // 先用最近两分钟内的缓存位置，快而且省电
        Location best = null;
        try {
            for (String p : lm.getAllProviders()) {
                Location l = lm.getLastKnownLocation(p);
                if (l != null && System.currentTimeMillis() - l.getTime() < MAX_CACHE_AGE_MS && (best == null || l.getAccuracy() < best.getAccuracy())) best = l;
            }
        } catch (SecurityException ignored) {}
        if (best != null) { call.resolve(toJs(best)); return; }

        if (providers.isEmpty()) {
            call.reject("这台手机没有可用的网络定位服务，请连上网络或打开 WLAN 后重试", "NO_PROVIDER");
            return;
        }

        Handler main = new Handler(Looper.getMainLooper());
        final boolean[] done = { false };
        final List<LocationListener> listeners = new ArrayList<>();
        Runnable cleanup = () -> { for (LocationListener l : listeners) lm.removeUpdates(l); };

        for (String provider : providers) {
            LocationListener listener = new LocationListener() {
                @Override public void onLocationChanged(Location location) {
                    if (done[0]) return;
                    done[0] = true;
                    cleanup.run();
                    call.resolve(toJs(location));
                }
                @Override public void onStatusChanged(String p, int s, Bundle b) {}
                @Override public void onProviderEnabled(String p) {}
                @Override public void onProviderDisabled(String p) {}
            };
            listeners.add(listener);
            try {
                lm.requestLocationUpdates(provider, 0, 0, listener, Looper.getMainLooper());
            } catch (SecurityException | IllegalArgumentException ignored) {}
        }

        main.postDelayed(() -> {
            if (done[0]) return;
            done[0] = true;
            cleanup.run();
            call.reject("定位超时，请到室外或连上 WLAN 后重试", "TIMEOUT");
        }, TIMEOUT_MS);
    }

    private JSObject toJs(Location l) {
        JSObject coords = new JSObject();
        coords.put("latitude", l.getLatitude());
        coords.put("longitude", l.getLongitude());
        coords.put("accuracy", l.getAccuracy());
        JSObject r = new JSObject();
        r.put("coords", coords);
        r.put("timestamp", l.getTime());
        return r;
    }
}
