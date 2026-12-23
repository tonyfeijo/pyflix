package com.pyflix.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.appcompat.app.AppCompatActivity;
import androidx.mediarouter.app.MediaRouteButton;

import com.google.android.gms.cast.CastDevice;
import com.google.android.gms.cast.MediaInfo;
import com.google.android.gms.cast.MediaLoadOptions;
import com.google.android.gms.cast.MediaMetadata;
import com.google.android.gms.cast.framework.CastButtonFactory;
import com.google.android.gms.cast.framework.CastContext;
import com.google.android.gms.cast.framework.CastSession;
import com.google.android.gms.cast.framework.SessionManager;
import com.google.android.gms.cast.framework.SessionManagerListener;
import com.google.android.gms.cast.framework.media.RemoteMediaClient;
import com.google.android.gms.common.images.WebImage;

import org.json.JSONObject;

/**
 * Contenedor nativo de PyFlix.
 *
 * Carga la web desplegada en Vercel en un WebView propio para que se comporte
 * como una app: pantalla completa, video horizontal, sin barra del navegador,
 * boton atras integrado y pantalla de error con reintento.
 *
 * Transmitir a la TV: el WebView no puede usar Google Cast por si solo, asi que
 * la web llama al puente `window.PyFlixNative` y esta actividad usa el SDK
 * nativo de Cast con el receptor por defecto (Chromecast / Google TV / Android
 * TV). La web construye la URL HLS transcodificada por Jellyfin.
 */
public class MainActivity extends AppCompatActivity {

    /** Web que abre la app. El tunel de Jellyfin se resuelve en el servidor. */
    private static final String HOME_URL = "https://pyflix-three.vercel.app/";
    /** Todo lo que sea de este dominio se queda dentro de la app. */
    private static final String APP_HOST = "pyflix-three.vercel.app";

    private FrameLayout root;
    private FrameLayout webContainer;
    private WebView webView;
    private ProgressBar progress;
    private LinearLayout errorView;
    private TextView errorText;

    /** true si la ultima carga principal fallo (evita ocultar el error). */
    private boolean pageFailed = false;
    /** Ultima URL que no se pudo cargar, para reintentar. */
    private String failedUrl = HOME_URL;

    /** Vista a pantalla completa que entrega el WebView (video). */
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;

    /** Google Cast. null si el movil no tiene Play Services o fallo al iniciar. */
    private CastContext castContext;
    private SessionManager sessionManager;
    /** Boton de Cast invisible: solo sirve para abrir su dialogo de TVs. */
    private MediaRouteButton castButton;
    /** Ultimo titulo pedido por la web, a la espera de que elija TV. */
    private String pendingCastJson;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        root = findViewById(R.id.root);
        webContainer = findViewById(R.id.web_container);
        webView = findViewById(R.id.webview);
        progress = findViewById(R.id.progress);
        errorView = findViewById(R.id.error_view);
        errorText = findViewById(R.id.error_text);

        findViewById(R.id.retry_button).setOnClickListener(v -> retry());
        setupCast();
        setupWebView();
        webView.addJavascriptInterface(new CastBridge(), "PyFlixNative");
        webView.loadUrl(HOME_URL);
    }

    /** Prepara Google Cast. Si falla, la app sigue funcionando sin transmitir. */
    private void setupCast() {
        try {
            castContext = CastContext.getSharedInstance(this);
            sessionManager = castContext.getSessionManager();
        } catch (RuntimeException error) {
            castContext = null;
            sessionManager = null;
            return;
        }

        // El MediaRouteButton tiene que estar en la ventana para que
        // showDialog() encuentre la actividad; queda invisible (1 dp, alfa 0).
        // setUpMediaRouteButton debe ejecutarse antes de anadirlo a la vista.
        castButton = new MediaRouteButton(this);
        castButton.setAlpha(0f);
        CastButtonFactory.setUpMediaRouteButton(getApplicationContext(), castButton);
        root.addView(castButton, new FrameLayout.LayoutParams(1, 1));
        sessionManager.addSessionManagerListener(sessionListener, CastSession.class);
    }

    /** Avisos del SDK de Cast sobre la sesion con la TV. */
    private final SessionManagerListener<CastSession> sessionListener =
            new SessionManagerListener<CastSession>() {
                @Override
                public void onSessionStarted(CastSession session, String sessionId) {
                    onCastSessionReady(session);
                }

                @Override
                public void onSessionResumed(CastSession session, boolean wasSuspended) {
                    onCastSessionReady(session);
                }

                @Override
                public void onSessionEnded(CastSession session, int error) {
                    pendingCastJson = null;
                    notificarWeb("disconnected", "");
                }

                @Override
                public void onSessionStartFailed(CastSession session, int error) {
                    pendingCastJson = null;
                    notificarWeb("error", "");
                }

                @Override
                public void onSessionResumeFailed(CastSession session, int error) {
                    pendingCastJson = null;
                    notificarWeb("error", "");
                }

                @Override
                public void onSessionStarting(CastSession session) {
                }

                @Override
                public void onSessionEnding(CastSession session) {
                }

                @Override
                public void onSessionResuming(CastSession session, String sessionId) {
                }

                @Override
                public void onSessionSuspended(CastSession session, int reason) {
                }
            };

    /** La TV ya esta conectada: carga en ella el titulo que pidio la web. */
    private void onCastSessionReady(CastSession session) {
        String json = pendingCastJson;
        if (json == null) return;
        pendingCastJson = null;
        loadOnCastSession(session, json);
    }

    /** Carga la URL HLS en el receptor por defecto de la TV. */
    private void loadOnCastSession(CastSession session, String json) {
        try {
            JSONObject data = new JSONObject(json);
            String url = data.getString("url");
            String title = data.optString("title", "PyFlix");
            String subtitle = data.optString("subtitle", "");
            String poster = data.optString("posterUrl", "");
            long positionMs = Math.max(0L, Math.round(data.optDouble("position", 0) * 1000.0));

            RemoteMediaClient client = session.getRemoteMediaClient();
            if (client == null) {
                notificarWeb("error", "");
                return;
            }

            MediaMetadata metadata = new MediaMetadata(MediaMetadata.MEDIA_TYPE_MOVIE);
            metadata.putString(MediaMetadata.KEY_TITLE, title);
            if (!subtitle.isEmpty()) {
                metadata.putString(MediaMetadata.KEY_SUBTITLE, subtitle);
            }
            if (!poster.isEmpty()) {
                try {
                    metadata.addImage(new WebImage(Uri.parse(poster)));
                } catch (RuntimeException ignored) {
                    // Poster invalido: la TV reproduce igual sin caratula.
                }
            }

            MediaInfo mediaInfo = new MediaInfo.Builder(url)
                    .setStreamType(MediaInfo.STREAM_TYPE_BUFFERED)
                    .setContentType("application/x-mpegURL")
                    .setMetadata(metadata)
                    .build();
            MediaLoadOptions options = new MediaLoadOptions.Builder()
                    .setAutoplay(true)
                    .setPlayPosition(positionMs)
                    .build();

            final String deviceName = getCastDeviceName(session);
            client.load(mediaInfo, options).setResultCallback(result -> {
                if (result.getStatus().isSuccess()) {
                    notificarWeb("connected", deviceName);
                } else {
                    notificarWeb("error", "");
                }
            });
        } catch (Exception error) {
            notificarWeb("error", "");
        }
    }

    private String getCastDeviceName(CastSession session) {
        try {
            CastDevice device = session.getCastDevice();
            if (device != null) {
                String name = device.getFriendlyName();
                if (name != null && !name.trim().isEmpty()) return name.trim();
            }
        } catch (RuntimeException ignored) {
            // Sin nombre de dispositivo: se usa el generico.
        }
        return "TV";
    }

    /** Llama a la funcion que la web registra en window.__pyflixCastNative. */
    private void notificarWeb(String estado, String dispositivo) {
        runOnUiThread(() -> {
            if (webView == null) return;
            String js = "window.__pyflixCastNative && window.__pyflixCastNative("
                    + JSONObject.quote(estado) + ","
                    + JSONObject.quote(dispositivo == null ? "" : dispositivo) + ");";
            webView.evaluateJavascript(js, null);
        });
    }

    /** Puente que la web invoca como window.PyFlixNative. */
    private final class CastBridge {
        @JavascriptInterface
        public void cast(String payloadJson) {
            runOnUiThread(() -> {
                if (sessionManager == null || castButton == null) {
                    notificarWeb("error", "");
                    return;
                }
                pendingCastJson = payloadJson;
                CastSession current = sessionManager.getCurrentCastSession();
                if (current != null && current.isConnected()) {
                    onCastSessionReady(current);
                    return;
                }
                // Abre el dialogo nativo con las TVs disponibles en la red.
                if (!castButton.showDialog()) {
                    pendingCastJson = null;
                    notificarWeb("error", "");
                }
            });
        }

        @JavascriptInterface
        public void stopCast() {
            runOnUiThread(() -> {
                pendingCastJson = null;
                if (sessionManager != null) {
                    try {
                        sessionManager.endCurrentSession(true);
                    } catch (RuntimeException ignored) {
                        // Sesion ya cerrada.
                    }
                }
                notificarWeb("disconnected", "");
            });
        }
    }

    private void setupWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        // El reproductor y la intro arrancan audio/video tras un clic; el
        // WebView no debe exigir un segundo gesto.
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setUserAgentString(s.getUserAgentString() + " PyFlixAndroid/" + BuildConfig.VERSION_NAME);

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);

        webView.setBackgroundColor(Color.parseColor("#0B0B0B"));
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                String host = uri.getHost();
                boolean isWeb = "http".equals(scheme) || "https".equals(scheme);
                if (isWeb && host != null && (host.equals(APP_HOST) || host.endsWith("." + APP_HOST))) {
                    return false;
                }
                // Cualquier otro enlace (web externa, mailto, tel...) fuera de la app.
                openExternal(uri);
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageFailed = false;
                progress.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progress.setVisibility(View.GONE);
                if (!pageFailed && errorView.getVisibility() == View.VISIBLE) {
                    errorView.setVisibility(View.GONE);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                pageFailed = true;
                failedUrl = request.getUrl() != null ? request.getUrl().toString() : HOME_URL;
                showError(error.getErrorCode());
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progress.setProgress(newProgress);
                if (newProgress >= 100) {
                    progress.setVisibility(View.GONE);
                } else if (progress.getVisibility() != View.VISIBLE && !pageFailed) {
                    progress.setVisibility(View.VISIBLE);
                }
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                customView = view;
                customViewCallback = callback;
                view.setBackgroundColor(Color.BLACK);
                root.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT));
                webContainer.setVisibility(View.INVISIBLE);
                enterFullscreen();
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen();
            }
        });
    }

    private void retry() {
        pageFailed = false;
        errorView.setVisibility(View.GONE);
        progress.setVisibility(View.VISIBLE);
        String destino = failedUrl != null && failedUrl.startsWith("http") ? failedUrl : HOME_URL;
        webView.loadUrl(destino);
    }

    private void showError(int errorCode) {
        progress.setVisibility(View.GONE);
        boolean sinRed = errorCode == WebViewClient.ERROR_HOST_LOOKUP
                || errorCode == WebViewClient.ERROR_CONNECT
                || errorCode == WebViewClient.ERROR_TIMEOUT
                || errorCode == WebViewClient.ERROR_FAILED_SSL_HANDSHAKE;
        errorText.setText(sinRed
                ? getString(R.string.error_network)
                : getString(R.string.error_generic));
        errorView.setVisibility(View.VISIBLE);
    }

    private void openExternal(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (ActivityNotFoundException ignored) {
            // No hay app que abra ese enlace: se ignora.
        }
    }

    private void enterFullscreen() {
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
    }

    private void exitFullscreen() {
        if (customView == null) return;
        root.removeView(customView);
        customView = null;
        if (customViewCallback != null) {
            customViewCallback.onCustomViewHidden();
            customViewCallback = null;
        }
        webContainer.setVisibility(View.VISIBLE);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    @Override
    public void onBackPressed() {
        if (customView != null) {
            exitFullscreen();
            return;
        }
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onDestroy() {
        exitFullscreen();
        if (sessionManager != null) {
            try {
                sessionManager.removeSessionManagerListener(sessionListener, CastSession.class);
                sessionManager.endCurrentSession(true);
            } catch (RuntimeException ignored) {
                // Sin sesion activa o Play Services ya desconectado.
            }
        }
        if (webView != null) {
            webView.stopLoading();
            webView.loadUrl("about:blank");
            if (webView.getParent() instanceof ViewGroup) {
                ((ViewGroup) webView.getParent()).removeView(webView);
            }
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
