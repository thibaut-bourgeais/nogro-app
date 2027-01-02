package app.nogro.coach;

import android.content.Intent;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // When Android recreates the activity or reopens it from the recents, it replays the original intent:
        // drop the widget action so the camera does not open a second time.
        Intent intent = getIntent();
        boolean replayed = savedInstanceState != null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        if (replayed) intent.removeExtra(QuickAddPlugin.EXTRA_ACTION);

        registerPlugin(QuickAddPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
