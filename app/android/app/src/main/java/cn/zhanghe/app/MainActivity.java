package cn.zhanghe.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 热更新的界面上次没能正常启动，就在加载界面前退回包里自带的界面
        LiveUpdatePlugin.guardBeforeStart(this);
        // 本项目自带的原生插件要在 super.onCreate 之前注册
        registerPlugin(ApkUpdaterPlugin.class);
        registerPlugin(NativeLocationPlugin.class);
        registerPlugin(HomeScreenPlugin.class);
        registerPlugin(LiveUpdatePlugin.class);
        registerPlugin(LiveActivityPlugin.class);
        registerPlugin(TtsPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
