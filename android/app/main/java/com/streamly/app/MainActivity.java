package com.streamly.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.net.URI;

public class MainActivity extends Activity {
    private WebView webView;
    private View errorView;
    private View setupView;
    private EditText urlInput;
    private TextView errorUrlText;
    private String serverUrl = "";
    private boolean nativeFullscreen = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        webView = findViewById(R.id.webview);
        errorView = findViewById(R.id.errorView);
        setupView = findViewById(R.id.setupView);
        errorUrlText = findViewById(R.id.errorUrl);
        urlInput = findViewById(R.id.urlInput);

        configureWebView();

        findViewById(R.id.serverBtn).setOnClickListener(v -> showServerDialog());
        findViewById(R.id.retryBtn).setOnClickListener(v -> {
            if (serverUrl.isEmpty()) showSetup();
            else webView.loadUrl(serverUrl);
        });
        findViewById(R.id.changeBtn).setOnClickListener(v -> showServerDialog());
        findViewById(R.id.setupContinue).setOnClickListener(v -> {
            String normalized = normalizeUrl(urlInput.getText().toString());
            if (normalized == null) {
                Toast.makeText(this, "Enter a valid server URL", Toast.LENGTH_SHORT).show();
                return;
            }
            saveAndLoad(normalized);
        });

        String saved = getSharedPreferences("streamly", MODE_PRIVATE).getString("server_url", "");
        if (saved.isEmpty()) {
            showSetup();
        } else {
            serverUrl = saved;
            showWeb();
            webView.loadUrl(serverUrl);
        }
    }

    private void configureWebView() {
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setLoadsImagesAutomatically(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setUseWideViewPort(false);
        settings.setLoadWithOverviewMode(false);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                errorView.setVisibility(View.GONE);
                webView.setVisibility(View.VISIBLE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showError(request.getUrl().toString());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return false;
            }
        });

        webView.addJavascriptInterface(new Bridge(), "StreamlyApp");
    }

    private class Bridge {
        @JavascriptInterface
        public void setFullscreen(boolean full) {
            runOnUiThread(() -> setNativeFullscreen(full));
        }
    }

    private void showSetup() {
        errorView.setVisibility(View.GONE);
        webView.setVisibility(View.GONE);
        setupView.setVisibility(View.VISIBLE);
        if (serverUrl.isEmpty()) urlInput.setHint("http://192.168.0.113:8080");
        else urlInput.setText(serverUrl);
    }

    private void showWeb() {
        setupView.setVisibility(View.GONE);
        errorView.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
    }

    private void showError(String url) {
        webView.setVisibility(View.GONE);
        errorView.setVisibility(View.VISIBLE);
        errorUrlText.setText(url == null ? "" : url);
    }

    private void saveAndLoad(String url) {
        serverUrl = url;
        getSharedPreferences("streamly", MODE_PRIVATE).edit().putString("server_url", url).apply();
        showWeb();
        webView.loadUrl(url);
        Toast.makeText(this, "Connected to " + url, Toast.LENGTH_SHORT).show();
    }

    private String normalizeUrl(String raw) {
        String value = raw.trim();
        if (value.isEmpty()) return null;
        if (!value.startsWith("http://") && !value.startsWith("https://")) value = "http://" + value;
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            if (scheme == null || (!scheme.equalsIgnoreCase("http") && !scheme.equalsIgnoreCase("https"))) return null;
            if (uri.getHost() == null || uri.getHost().isEmpty()) return null;
            return value;
        } catch (Exception e) {
            return null;
        }
    }

    private void showServerDialog() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int padding = (int) (16 * getResources().getDisplayMetrics().density);
        layout.setPadding(padding, padding, padding, padding);

        TextView title = new TextView(this);
        title.setText("Server URL");
        title.setTextSize(18);
        title.setPadding(0, 0, 0, 8);
        layout.addView(title);

        EditText dialogInput = new EditText(this);
        dialogInput.setHint("http://192.168.0.113:8080");
        dialogInput.setText(serverUrl);
        dialogInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        if (dialogInput.getText() != null) dialogInput.setSelection(dialogInput.getText().length());
        layout.addView(dialogInput);

        TextView hint = new TextView(this);
        hint.setText("Address of the device running the Streamly server, on the same Wi-Fi.");
        hint.setTextSize(12);
        hint.setPadding(0, 8, 0, 0);
        layout.addView(hint);

        new AlertDialog.Builder(this)
                .setTitle("Server")
                .setView(layout)
                .setPositiveButton("Save", (dialog, which) -> {
                    String normalized = normalizeUrl(dialogInput.getText().toString());
                    if (normalized == null) {
                        Toast.makeText(this, "Enter a valid server URL", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    saveAndLoad(normalized);
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void setNativeFullscreen(boolean full) {
        nativeFullscreen = full;
        if (full) {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
            webView.evaluateJavascript("document.body.classList.add('native-fullscreen')", null);
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
            webView.evaluateJavascript("document.body.classList.remove('native-fullscreen')", null);
        }
    }

    @Override
    public void onBackPressed() {
        if (nativeFullscreen) {
            setNativeFullscreen(false);
            return;
        }
        if (webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }
}