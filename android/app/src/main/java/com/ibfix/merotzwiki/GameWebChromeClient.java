package com.ibfix.merotzwiki;

import android.net.Uri;
import android.webkit.PermissionRequest;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

/**
 * Capacitor's chrome client grants any WebView permission request. This one only lets the game's own
 * site capture audio (walkie-talkie): the runtime RECORD_AUDIO permission is then requested by
 * Capacitor's handler. Everything else is denied.
 */
public class GameWebChromeClient extends BridgeWebChromeClient {
    public GameWebChromeClient(Bridge bridge) {
        super(bridge);
    }

    @Override
    public void onPermissionRequest(final PermissionRequest request) {
        final Uri origin = request.getOrigin();
        final String[] allowed = MediaPermissionPolicy.allowedResources(origin == null ? null : origin.toString(), request.getResources());
        if (allowed.length == 0) {
            request.deny();
            return;
        }
        // hand only the allowed resources to Capacitor (which asks for RECORD_AUDIO at runtime, then grants)
        super.onPermissionRequest(new PermissionRequest() {
            @Override public Uri getOrigin() { return origin; }
            @Override public String[] getResources() { return allowed; }
            @Override public void grant(String[] resources) { request.grant(allowed); }
            @Override public void deny() { request.deny(); }
        });
    }
}
