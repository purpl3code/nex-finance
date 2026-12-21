package com.nexfinance.app;

import android.app.Notification;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/**
 * Serviço que escuta notificações dos apps de banco e salva cada possível
 * compra de cartão imediatamente em SharedPreferences, para não perder
 * nada se a notificação for dispensada antes de abrir o app.
 *
 * Privacidade: filtra SOMENTE pacotes de bancos conhecidos. Nenhum
 * conteúdo de notificação é enviado para fora do celular e não há
 * leitura de SMS. O JavaScript do app (services/notificationListenerService.ts)
 * lê essa caixa de entrada ao abrir o app e o parser
 * (utils/notificationParser.ts) decide o que é compra de verdade.
 */
public class NexNotificationListenerService extends NotificationListenerService {

    static final String PREFS_NAME = "nex_notification_inbox";
    static final String PREFS_KEY_PURCHASES = "purchases";
    private static final int MAX_STORED = 50;
    private static final long MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000; // 7 dias
    private static final long DEDUPE_WINDOW_MS = 60 * 1000; // 60s

    /** Pacotes Android dos apps de banco monitorados. */
    private static final Set<String> BANK_PACKAGES = new HashSet<>(Arrays.asList(
            "com.nu.production",          // Nubank
            "com.itau",                   // Itaú
            "com.bradesco",               // Bradesco
            "com.santander.app",          // Santander
            "com.c6bank.app",             // C6 Bank
            "br.com.intermedium",         // Inter
            "br.com.btgpactual.wealth",   // BTG Pactual
            "br.com.xp.investimentos",    // XP
            "br.com.gabba.Caixa",         // Caixa
            "com.mercadopago.wallet"      // Mercado Pago
    ));

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || sbn.getNotification() == null) return;

        String packageName = sbn.getPackageName();
        if (packageName == null || !BANK_PACKAGES.contains(packageName)) return;
        // Nunca escutar as próprias notificações do app.
        if (packageName.equals(getPackageName())) return;

        Notification notification = sbn.getNotification();
        Bundle extras = notification.extras;
        if (extras == null) return;

        CharSequence title = extras.getCharSequence(Notification.EXTRA_TITLE);
        CharSequence text = extras.getCharSequence(Notification.EXTRA_TEXT);
        if (text == null) text = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
        if (text == null) {
            CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
            if (lines != null && lines.length > 0) {
                text = TextUtils.join(" ", lines);
            }
        }
        // Alguns bancos colocam o conteúdo inteiro (inclusive o valor) no título.
        if (text == null) text = title;
        if (text == null) return;

        String titleStr = title != null ? title.toString() : "";
        String textStr = text.toString();
        // Só vale a pena guardar notificações com valor em reais; o parser
        // em JS descarta o que não for compra nem Pix (fatura, saldo...).
        if (!textStr.contains("R$") && !titleStr.contains("R$")) return;

        storePurchase(packageName, titleStr, textStr, sbn.getPostTime());
    }

    @Override
    public void onNotificationRemoved(StatusBarNotification sbn) {
        // Intencionalmente vazio: a compra já foi salva no onNotificationPosted,
        // dispensar a notificação não apaga o registro pendente.
    }

    private synchronized void storePurchase(String packageName, String title, String text, long postedAt) {
        try {
            JSONArray stored = readStored();
            JSONArray kept = new JSONArray();
            long now = System.currentTimeMillis();

            for (int i = 0; i < stored.length(); i++) {
                JSONObject entry = stored.optJSONObject(i);
                if (entry == null) continue;
                long entryTime = entry.optLong("postedAt", 0);
                if (now - entryTime > MAX_AGE_MS) continue;
                // Deduplica: mesma notificação repostada em até 60s.
                if (entry.optString("packageName", "").equals(packageName)
                        && entry.optString("title", "").equals(title)
                        && entry.optString("text", "").equals(text)
                        && Math.abs(entryTime - postedAt) <= DEDUPE_WINDOW_MS) {
                    return;
                }
                kept.put(entry);
            }

            JSONObject entry = new JSONObject();
            entry.put("id", UUID.randomUUID().toString());
            entry.put("title", title);
            entry.put("text", text);
            entry.put("packageName", packageName);
            entry.put("postedAt", postedAt);
            kept.put(entry);

            // Limita o tamanho: descarta as mais antigas.
            while (kept.length() > MAX_STORED) {
                kept.remove(0);
            }

            getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(PREFS_KEY_PURCHASES, kept.toString())
                    .apply();
        } catch (Exception ignored) {
            // Nunca derrubar o serviço por falha de persistência.
        }
    }

    private JSONArray readStored() {
        try {
            String raw = getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
                    .getString(PREFS_KEY_PURCHASES, "[]");
            return new JSONArray(raw);
        } catch (Exception e) {
            return new JSONArray();
        }
    }
}
