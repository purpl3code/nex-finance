package com.nexfinance.app;

import android.content.Intent;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Ponte Capacitor para o NexNotificationListenerService.
 *
 * Métodos:
 * - isEnabled: o usuário ativou o Nex Finance em "Acesso a notificações"?
 * - openSettings: abre a tela do Android para ativar o acesso.
 * - getPendingPurchases: lê a caixa de entrada salva pelo serviço.
 * - clearPendingPurchase: remove um item da caixa (após importar no JS).
 */
@CapacitorPlugin(name = "NotificationListener")
public class NotificationListenerPlugin extends Plugin {

    @PluginMethod
    public void isEnabled(PluginCall call) {
        boolean enabled = false;
        try {
            enabled = NotificationManagerCompat
                    .getEnabledListenerPackages(getContext())
                    .contains(getContext().getPackageName());
        } catch (Exception ignored) {
            // Mantém false em caso de erro.
        }
        JSObject result = new JSObject();
        result.put("enabled", enabled);
        call.resolve(result);
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception error) {
            call.reject("Não foi possível abrir as configurações de notificações.", error);
        }
    }

    @PluginMethod
    public void getPendingPurchases(PluginCall call) {
        JSArray purchases = new JSArray();
        try {
            String raw = getContext()
                    .getSharedPreferences(
                            NexNotificationListenerService.PREFS_NAME,
                            android.content.Context.MODE_PRIVATE)
                    .getString(NexNotificationListenerService.PREFS_KEY_PURCHASES, "[]");
            JSONArray stored = new JSONArray(raw);
            for (int i = 0; i < stored.length(); i++) {
                JSONObject entry = stored.optJSONObject(i);
                if (entry == null) continue;
                JSObject item = new JSObject();
                item.put("id", entry.optString("id", ""));
                item.put("title", entry.optString("title", ""));
                item.put("text", entry.optString("text", ""));
                item.put("packageName", entry.optString("packageName", ""));
                item.put("postedAt", entry.optLong("postedAt", 0));
                purchases.put(item);
            }
        } catch (Exception ignored) {
            // Retorna lista vazia em caso de erro.
        }
        JSObject result = new JSObject();
        result.put("purchases", purchases);
        call.resolve(result);
    }

    @PluginMethod
    public void clearPendingPurchase(PluginCall call) {
        String id = call.getString("id", "");
        if (id.isEmpty()) {
            call.reject("ID da compra não informado.");
            return;
        }
        try {
            String raw = getContext()
                    .getSharedPreferences(
                            NexNotificationListenerService.PREFS_NAME,
                            android.content.Context.MODE_PRIVATE)
                    .getString(NexNotificationListenerService.PREFS_KEY_PURCHASES, "[]");
            JSONArray stored = new JSONArray(raw);
            JSONArray kept = new JSONArray();
            for (int i = 0; i < stored.length(); i++) {
                JSONObject entry = stored.optJSONObject(i);
                if (entry == null) continue;
                if (!id.equals(entry.optString("id", ""))) {
                    kept.put(entry);
                }
            }
            getContext()
                    .getSharedPreferences(
                            NexNotificationListenerService.PREFS_NAME,
                            android.content.Context.MODE_PRIVATE)
                    .edit()
                    .putString(NexNotificationListenerService.PREFS_KEY_PURCHASES, kept.toString())
                    .apply();
            call.resolve();
        } catch (Exception error) {
            call.reject("Não foi possível remover a compra detectada.", error);
        }
    }
}
