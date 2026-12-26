package cn.zhanghe.app;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.widget.ArrayAdapter;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/** 从桌面手动添加掌盒卡片时，选择要显示哪个小应用 */
public class WidgetConfigActivity extends Activity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        int widgetId = getIntent().getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
        setResult(RESULT_CANCELED, new Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId));
        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) { finish(); return; }

        boolean night = (getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK)
            == android.content.res.Configuration.UI_MODE_NIGHT_YES;
        int bg = night ? Color.parseColor("#111113") : Color.parseColor("#F6F5F2");
        int ink = night ? Color.parseColor("#F2F2F3") : Color.parseColor("#1D1D1F");

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(bg);
        int pad = dp(20);
        root.setPadding(pad, dp(48), pad, pad);

        TextView title = new TextView(this);
        title.setText("选择要放到桌面的小应用");
        title.setTextColor(ink);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        root.addView(title);

        JSONArray apps = PocketWidgetProvider.cachedApps(this);
        if (apps.length() == 0) {
            TextView empty = new TextView(this);
            empty.setText("还没有支持桌面卡片的小应用。\n\n先打开掌盒登录，并确认小应用里有卡片内容（例如在 Agent 里说「把喝水进度做成桌面卡片」）。");
            empty.setTextColor(Color.GRAY);
            empty.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
            empty.setPadding(0, dp(16), 0, 0);
            root.addView(empty);
            setContentView(root);
            return;
        }

        List<String> labels = new ArrayList<>();
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < apps.length(); i++) {
            JSONObject a = apps.optJSONObject(i);
            if (a == null) continue;
            ids.add(a.optString("id"));
            labels.add(a.optString("icon") + "  " + a.optString("name"));
        }
        ListView list = new ListView(this);
        list.setAdapter(new ArrayAdapter<String>(this, android.R.layout.simple_list_item_1, labels) {
            @Override
            public android.view.View getView(int position, android.view.View convertView, android.view.ViewGroup parent) {
                TextView t = (TextView) super.getView(position, convertView, parent);
                t.setTextColor(ink);
                t.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
                t.setGravity(Gravity.CENTER_VERTICAL);
                t.setMinHeight(dp(56));
                return t;
            }
        });
        list.setOnItemClickListener((parent, view, position, id) -> {
            PocketWidgetProvider.bindWidget(this, widgetId, ids.get(position));
            PocketWidgetProvider.render(this, AppWidgetManager.getInstance(this), widgetId);
            setResult(RESULT_OK, new Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId));
            finish();
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f);
        lp.topMargin = dp(12);
        root.addView(list, lp);
        setContentView(root);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
