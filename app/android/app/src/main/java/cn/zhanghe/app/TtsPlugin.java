package cn.zhanghe.app;

import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONObject;

/**
 * 朗读：用手机系统自带的语音引擎（TextToSpeech）读文字。
 * speak({items:[{id,text}], rate}) 按顺序排队朗读；每段开始/读完通过 "ttsState" 事件通知页面。
 */
@CapacitorPlugin(name = "Tts")
public class TtsPlugin extends Plugin {
    private TextToSpeech tts;
    private boolean ready = false;
    private boolean chinese = false;
    private final List<Runnable> waiting = new ArrayList<>();
    // 每个 utteranceId 对应的条目 id，以及它是不是该条目的第一段/最后一段
    private final Map<String, String[]> chunkInfo = new HashMap<>();
    private String lastUtterance = null;
    private int session = 0;

    private void ensure(Runnable then) {
        if (ready) { then.run(); return; }
        waiting.add(then);
        if (tts != null) return;
        tts = new TextToSpeech(getContext(), status -> {
            if (status == TextToSpeech.SUCCESS) {
                int r = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                chinese = r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED;
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String uid) { fire(uid, true); }
                    @Override public void onDone(String uid) { fire(uid, false); }
                    @Override public void onError(String uid) { emit("error", idOf(uid)); }
                    @Override public void onStop(String uid, boolean interrupted) { }
                });
                ready = true;
            }
            List<Runnable> list = new ArrayList<>(waiting);
            waiting.clear();
            for (Runnable r2 : list) r2.run();
        });
    }

    private String idOf(String uid) {
        String[] info = chunkInfo.get(uid);
        return info == null ? null : info[0];
    }

    private void fire(String uid, boolean start) {
        String[] info = chunkInfo.get(uid);
        if (info == null) return;
        if (start && "1".equals(info[1])) emit("start", info[0]);
        if (!start && "1".equals(info[2])) {
            emit("done", info[0]);
            if (uid.equals(lastUtterance)) emit("end", null);
        }
    }

    private void emit(String state, String id) {
        JSObject o = new JSObject();
        o.put("state", state);
        if (id != null) o.put("id", id);
        notifyListeners("ttsState", o);
    }

    /** 把长文按句号等标点切成不超过 max 字的段，避免超过引擎单次长度限制 */
    private static List<String> split(String text, int max) {
        List<String> out = new ArrayList<>();
        StringBuilder cur = new StringBuilder();
        for (String part : text.split("(?<=[。！？!?；;\\n])")) {
            if (cur.length() + part.length() > max && cur.length() > 0) { out.add(cur.toString()); cur.setLength(0); }
            while (part.length() > max) { out.add(part.substring(0, max)); part = part.substring(max); }
            cur.append(part);
        }
        if (cur.toString().trim().length() > 0) out.add(cur.toString());
        return out;
    }

    @PluginMethod
    public void check(PluginCall call) {
        ensure(() -> {
            JSObject r = new JSObject();
            r.put("available", ready);
            r.put("chinese", chinese);
            call.resolve(r);
        });
    }

    @PluginMethod
    public void speak(PluginCall call) {
        JSArray items = call.getArray("items");
        float rate = call.getFloat("rate", 1.0f);
        if (items == null || items.length() == 0) { call.reject("没有要朗读的内容"); return; }
        ensure(() -> {
            if (!ready) { call.reject("这台手机没有可用的语音引擎"); return; }
            tts.stop();
            chunkInfo.clear();
            session++;
            tts.setSpeechRate(Math.max(0.5f, Math.min(2.0f, rate)));
            int max = Math.min(TextToSpeech.getMaxSpeechInputLength() - 10, 1500);
            String last = null;
            try {
                for (int i = 0; i < items.length(); i++) {
                    JSONObject it = items.getJSONObject(i);
                    String id = it.optString("id", String.valueOf(i));
                    List<String> parts = split(it.optString("text", ""), max);
                    for (int k = 0; k < parts.size(); k++) {
                        String uid = session + ":" + i + ":" + k;
                        chunkInfo.put(uid, new String[] { id, k == 0 ? "1" : "0", k == parts.size() - 1 ? "1" : "0" });
                        Bundle params = new Bundle();
                        tts.speak(parts.get(k), TextToSpeech.QUEUE_ADD, params, uid);
                        last = uid;
                    }
                }
            } catch (Exception e) {
                call.reject("朗读内容格式不对");
                return;
            }
            lastUtterance = last;
            JSObject r = new JSObject();
            r.put("chinese", chinese);
            call.resolve(r);
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (tts != null) tts.stop();
        chunkInfo.clear();
        lastUtterance = null;
        emit("stop", null);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; ready = false; }
    }
}
