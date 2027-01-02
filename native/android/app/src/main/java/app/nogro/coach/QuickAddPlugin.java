package app.nogro.coach;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.provider.MediaStore;
import android.view.inputmethod.InputMethodManager;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.getcapacitor.util.PermissionHelper;
import java.io.File;

/**
 * Link between the home screen widget and app.js.
 * The web page cannot open the camera or the keyboard without a tap inside the page, so both are done here.
 */
@CapacitorPlugin(name = "QuickAdd", permissions = @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }))
public class QuickAddPlugin extends Plugin {

    static final String EXTRA_ACTION = "app.nogro.coach.QUICK_ADD";

    /** Called for the launch intent and for every later one. */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        String action = intent.getStringExtra(EXTRA_ACTION);
        if (action == null) return;
        intent.removeExtra(EXTRA_ACTION);
        JSObject data = new JSObject();
        data.put("action", action);
        // Retained until app.js listens, for a cold start.
        notifyListeners("quickAdd", data, true);
    }

    // The cache folder is already covered by the FileProvider paths.
    private File photoFile() {
        return new File(getContext().getCacheDir(), "quick-meal.jpg");
    }

    private JSObject photoResult() {
        File file = photoFile();
        JSObject result = new JSObject();
        if (file.length() > 0) result.put("path", file.getAbsolutePath());
        return result;
    }

    /** Opens the camera. Resolves with { path }, or {} when cancelled. */
    @PluginMethod
    public void takePhoto(PluginCall call) {
        // Android refuses the camera intent only when CAMERA is declared (by a library, for example) but not granted.
        boolean declared = PermissionHelper.hasDefinedPermission(getContext(), Manifest.permission.CAMERA);
        if (declared && getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "cameraPermission");
        } else {
            openCamera(call);
        }
    }

    @PermissionCallback
    private void cameraPermission(PluginCall call) {
        if (call == null) return;
        if (getPermissionState("camera") == PermissionState.GRANTED) openCamera(call);
        else call.reject("accès à la caméra refusé");
    }

    private void openCamera(PluginCall call) {
        photoFile().delete();
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", photoFile());
        Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, uri)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(call, intent, "photoTaken");
        } catch (ActivityNotFoundException e) {
            call.reject("aucune application caméra");
        }
    }

    @ActivityCallback
    private void photoTaken(PluginCall call, ActivityResult result) {
        if (result.getResultCode() != Activity.RESULT_OK) photoFile().delete();
        // call is null when Android killed the app behind the camera: pendingPhoto() finds the file at the next start.
        if (call != null) call.resolve(photoResult());
    }

    /** A photo taken but not logged yet: { path } or {}. */
    @PluginMethod
    public void pendingPhoto(PluginCall call) {
        call.resolve(photoResult());
    }

    @PluginMethod
    public void clearPhoto(PluginCall call) {
        photoFile().delete();
        call.resolve();
    }

    @PluginMethod
    public void showKeyboard(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            getBridge().getWebView().requestFocus();
            InputMethodManager imm = (InputMethodManager) getContext().getSystemService(Context.INPUT_METHOD_SERVICE);
            imm.showSoftInput(getBridge().getWebView(), InputMethodManager.SHOW_IMPLICIT);
            call.resolve();
        });
    }
}
