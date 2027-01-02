package app.nogro.coach;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;

/** Home screen widget: three shortcuts that open the app directly on a way to log a meal. Shows no data. */
public class MealWidget extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_meal);
        views.setOnClickPendingIntent(R.id.widget_photo, open(context, 1, "photo"));
        views.setOnClickPendingIntent(R.id.widget_text, open(context, 2, "text"));
        views.setOnClickPendingIntent(R.id.widget_scan, open(context, 3, "scan"));
        manager.updateAppWidget(widgetIds, views);
    }

    private static PendingIntent open(Context context, int requestCode, String action) {
        Intent intent = new Intent(context, MainActivity.class)
            .putExtra(QuickAddPlugin.EXTRA_ACTION, action)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        // One request code per button: extras alone do not make two PendingIntents different.
        return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
