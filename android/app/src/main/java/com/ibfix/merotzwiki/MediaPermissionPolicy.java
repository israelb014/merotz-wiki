package com.ibfix.merotzwiki;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;

/**
 * Pure-Java policy for WebView permission requests (unit tested in src/test).
 * Only the game's own site may capture audio (walkie-talkie); camera and every other resource,
 * and any request from another origin, are refused.
 */
public final class MediaPermissionPolicy {
    public static final String GAME_HOST = "israelb014.github.io";
    public static final String AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE";

    private MediaPermissionPolicy() {}

    public static boolean isGameOrigin(String origin) {
        if (origin == null) return false;
        try {
            URI u = new URI(origin);
            return "https".equalsIgnoreCase(u.getScheme()) && GAME_HOST.equalsIgnoreCase(u.getHost()) && (u.getPort() == -1 || u.getPort() == 443);
        } catch (Exception e) {
            return false;
        }
    }

    /** The subset of requested resources that may be granted (empty → deny). */
    public static String[] allowedResources(String origin, String[] resources) {
        List<String> out = new ArrayList<>();
        if (isGameOrigin(origin) && resources != null) {
            for (String r : resources) if (AUDIO_CAPTURE.equals(r)) out.add(r);
        }
        return out.toArray(new String[0]);
    }
}
