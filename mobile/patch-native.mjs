#!/usr/bin/env node
/**
 * Tune Trail — native project patcher for Capacitor Android/iOS builds.
 *
 * Usage:
 *   node scripts/patch-native.mjs android
 *   node scripts/patch-native.mjs ios
 *
 * Android:
 *   - Registers the TuneTrailDownloadsPlugin (saves MP3s to public MediaStore Music/TuneTrail)
 *   - Adds legacy storage permissions (API <= 28 only) to AndroidManifest.xml
 * iOS:
 *   - Exposes the app Documents folder in the Files app as "On My iPad/iPhone -> TuneTrail"
 *   - Hides the status bar and forces fullscreen
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const target = String(process.argv[2] || '').trim().toLowerCase();

const MAIN_ACTIVITY_JAVA = `package com.tunetrail.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
  @Override
  public void onCreate(Bundle savedInstanceState) {
    registerPlugin(TuneTrailDownloadsPlugin.class);
    super.onCreate(savedInstanceState);
  }
}
`;

const DOWNLOADS_PLUGIN_JAVA = `package com.tunetrail.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

@CapacitorPlugin(
  name = "TuneTrailDownloads",
  permissions = {
    @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE, Manifest.permission.READ_EXTERNAL_STORAGE })
  }
)
public class TuneTrailDownloadsPlugin extends Plugin {
  private static final String FOLDER_NAME = "TuneTrail";

  private File playbackCacheDir() {
    File dir = new File(getContext().getCacheDir(), "tunetrail_downloads");
    if (!dir.exists()) dir.mkdirs();
    return dir;
  }

  private static String sanitizeName(String raw, String fallback) {
    String name = raw == null ? "" : raw.replaceAll("[\\\\\\\\/:*?\\"<>|\\\\x00-\\\\x1f]", " ").trim();
    String cleaned = name.replaceAll("\\\\.{2,}", ".").replaceAll("^\\\\.+", "").replaceAll("\\\\s+", " ").trim();
    if (cleaned.isEmpty()) cleaned = fallback;
    return cleaned.length() > 150 ? cleaned.substring(cleaned.length() - 150) : cleaned;
  }

  private File resolveConfinedFile(File baseDir, String fileName) throws Exception {
    String baseCanonical = baseDir.getCanonicalPath();
    File target = new File(baseDir, fileName);
    String targetCanonical = target.getCanonicalPath();
    if (!targetCanonical.startsWith(baseCanonical + File.separator)) {
      throw new SecurityException("Invalid file path");
    }
    return target;
  }

  private static boolean isAllowedAudioContentUri(String rawUri) {
    if (rawUri == null || rawUri.isEmpty()) return false;
    return rawUri.startsWith("content://media/external/audio/media/") ||
           rawUri.startsWith("content://media/external_primary/audio/media/");
  }

  @PluginMethod
  public void saveAudio(PluginCall call) {
    String fileName = sanitizeName(call.getString("fileName", "track.mp3"), "track.mp3");
    if (!fileName.toLowerCase().endsWith(".mp3")) fileName = fileName + ".mp3";
    String base64 = call.getString("base64");
    String title = call.getString("title", fileName.replaceAll("\\\\.mp3$", ""));
    String artist = call.getString("artist", "Unknown artist");
    if (base64 == null || base64.isEmpty()) { call.reject("Missing audio data"); return; }
    byte[] bytes;
    try { bytes = Base64.decode(base64, Base64.DEFAULT); } catch (Exception e) { call.reject("Invalid audio data"); return; }
    if (bytes.length < 1024) { call.reject("Audio file is empty"); return; }

    try {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && getPermissionState("storage") != PermissionState.GRANTED) {
        requestPermissionForAlias("storage", call, "storagePermissionCallback");
        return;
      }

      File cacheFile = resolveConfinedFile(playbackCacheDir(), fileName);
      writeBytes(cacheFile, bytes);

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        String contentUri = writeToMediaStore(fileName, title, artist, bytes);
        JSObject result = new JSObject();
        result.put("fileName", fileName);
        result.put("playbackPath", "file://" + cacheFile.getAbsolutePath());
        result.put("contentUri", contentUri);
        result.put("location", "Music/TuneTrail");
        call.resolve(result);
        return;
      }

      File publicDir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC), FOLDER_NAME);
      if (!publicDir.exists()) publicDir.mkdirs();
      writeBytes(resolveConfinedFile(publicDir, fileName), bytes);
      JSObject result = new JSObject();
      result.put("fileName", fileName);
      result.put("playbackPath", "file://" + cacheFile.getAbsolutePath());
      result.put("location", "Music/TuneTrail");
      call.resolve(result);
    } catch (Exception e) {
      call.reject("Could not save MP3: " + (e.getMessage() == null ? "unknown error" : e.getMessage()));
    }
  }

  @PermissionCallback
  private void storagePermissionCallback(PluginCall call) {
    if (getPermissionState("storage") == PermissionState.GRANTED) {
      saveAudio(call);
    } else {
      call.reject("Storage permission is required to save MP3 files to Music/TuneTrail.");
    }
  }

  private String writeToMediaStore(String fileName, String title, String artist, byte[] bytes) throws Exception {
    ContentResolver resolver = getContext().getContentResolver();
    ContentValues values = new ContentValues();
    values.put(MediaStore.Audio.Media.DISPLAY_NAME, fileName);
    values.put(MediaStore.Audio.Media.TITLE, title);
    values.put(MediaStore.Audio.Media.ARTIST, artist);
    values.put(MediaStore.Audio.Media.MIME_TYPE, "audio/mpeg");
    values.put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/" + FOLDER_NAME);
    values.put(MediaStore.Audio.Media.IS_MUSIC, 1);
    values.put(MediaStore.Audio.Media.IS_PENDING, 1);
    Uri collection = MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
    Uri item = resolver.insert(collection, values);
    if (item == null) throw new Exception("MediaStore insert failed");
    try (OutputStream out = resolver.openOutputStream(item)) {
      if (out == null) throw new Exception("MediaStore output stream unavailable");
      out.write(bytes);
      out.flush();
    }
    ContentValues done = new ContentValues();
    done.put(MediaStore.Audio.Media.IS_PENDING, 0);
    resolver.update(item, done, null, null);
    return item.toString();
  }

  @PluginMethod
  public void deleteAudio(PluginCall call) {
    String fileName = sanitizeName(call.getString("fileName", ""), "");
    if (fileName.isEmpty()) { call.reject("Missing file name"); return; }
    String contentUri = call.getString("contentUri");
    try {
      File cacheFile = resolveConfinedFile(playbackCacheDir(), fileName);
      if (cacheFile.exists()) cacheFile.delete();
      if (isAllowedAudioContentUri(contentUri)) {
        getContext().getContentResolver().delete(Uri.parse(contentUri), null, null);
      } else if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        File publicDir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC), FOLDER_NAME);
        File publicFile = resolveConfinedFile(publicDir, fileName);
        if (publicFile.exists()) publicFile.delete();
      }
      JSObject result = new JSObject();
      result.put("deleted", true);
      call.resolve(result);
    } catch (Exception e) {
      call.reject("Could not delete MP3: " + (e.getMessage() == null ? "unknown error" : e.getMessage()));
    }
  }

  @PluginMethod
  public void saveDocument(PluginCall call) {
    String fileName = sanitizeName(call.getString("fileName", "document.pdf"), "document.pdf");
    if (!fileName.toLowerCase().endsWith(".pdf")) fileName = fileName + ".pdf";
    String base64 = call.getString("base64");
    String mimeType = "application/pdf";
    if (base64 == null || base64.isEmpty()) { call.reject("Missing document data"); return; }
    byte[] bytes;
    try { bytes = Base64.decode(base64, Base64.DEFAULT); } catch (Exception e) { call.reject("Invalid document data"); return; }

    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        String contentUri = writeDocumentToMediaStore(fileName, mimeType, bytes);
        JSObject result = new JSObject();
        result.put("fileName", fileName);
        result.put("contentUri", contentUri);
        result.put("location", "Files > Downloads > TuneTrail");
        call.resolve(result);
        return;
      }
      if (getPermissionState("storage") != PermissionState.GRANTED) {
        requestPermissionForAlias("storage", call, "documentPermissionCallback");
        return;
      }
      File publicDir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), FOLDER_NAME);
      if (!publicDir.exists()) publicDir.mkdirs();
      writeBytes(resolveConfinedFile(publicDir, fileName), bytes);
      JSObject result = new JSObject();
      result.put("fileName", fileName);
      result.put("location", "Files > Downloads > TuneTrail");
      call.resolve(result);
    } catch (Exception e) {
      call.reject("Could not save document: " + (e.getMessage() == null ? "unknown error" : e.getMessage()));
    }
  }

  @PermissionCallback
  private void documentPermissionCallback(PluginCall call) {
    if (getPermissionState("storage") == PermissionState.GRANTED) {
      saveDocument(call);
    } else {
      call.reject("Storage permission is required to save PDFs to Downloads/TuneTrail.");
    }
  }

  private String writeDocumentToMediaStore(String fileName, String mimeType, byte[] bytes) throws Exception {
    ContentResolver resolver = getContext().getContentResolver();
    ContentValues values = new ContentValues();
    values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + FOLDER_NAME);
    values.put(MediaStore.Downloads.IS_PENDING, 1);
    Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
    Uri item = resolver.insert(collection, values);
    if (item == null) throw new Exception("Downloads insert failed");
    try (OutputStream out = resolver.openOutputStream(item)) {
      if (out == null) throw new Exception("Downloads output stream unavailable");
      out.write(bytes);
      out.flush();
    }
    ContentValues done = new ContentValues();
    done.put(MediaStore.Downloads.IS_PENDING, 0);
    resolver.update(item, done, null, null);
    return item.toString();
  }

  private static void writeBytes(File file, byte[] bytes) throws Exception {
    try (FileOutputStream fos = new FileOutputStream(file)) {
      fos.write(bytes);
      fos.flush();
    }
  }
}
`;

function patchAndroid() {
  const androidDir = path.join(root, 'android');
  if (!fs.existsSync(androidDir)) {
    console.error('[ERROR] android/ project not found. Run "npx cap add android" first.');
    process.exit(1);
  }
  const javaDir = path.join(androidDir, 'app', 'src', 'main', 'java', 'com', 'tunetrail', 'app');
  fs.mkdirSync(javaDir, { recursive: true });
  fs.writeFileSync(path.join(javaDir, 'MainActivity.java'), MAIN_ACTIVITY_JAVA, 'utf8');
  fs.writeFileSync(path.join(javaDir, 'TuneTrailDownloadsPlugin.java'), DOWNLOADS_PLUGIN_JAVA, 'utf8');

  const manifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
  let manifest = fs.readFileSync(manifestPath, 'utf8');
  const permissionLines = [
    '    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />',
    '    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />',
  ];
  if (!manifest.includes('android.permission.WRITE_EXTERNAL_STORAGE')) {
    const appTagIndex = manifest.indexOf('<application');
    if (appTagIndex < 0) throw new Error('AndroidManifest.xml is missing <application>');
    manifest = manifest.slice(0, appTagIndex) + permissionLines.join('\n') + '\n' + manifest.slice(appTagIndex);
    fs.writeFileSync(manifestPath, manifest, 'utf8');
  }

  const pkgPath = path.join(root, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : { version: '1.0.0' };
  const rawVersion = String(pkg.version || '1.0.0').replace(/^v/i, '').trim();
  const verParts = rawVersion.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const versionCode = Math.max(1, (verParts[0] || 1) * 10000 + (verParts[1] || 0) * 100 + (verParts[2] || 0));

  const buildGradlePath = path.join(androidDir, 'app', 'build.gradle');
  if (fs.existsSync(buildGradlePath)) {
    let gradle = fs.readFileSync(buildGradlePath, 'utf8');
    gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
    gradle = gradle.replace(/versionName\s+["'][^"']+["']/, `versionName "${rawVersion}"`);
    // Enable both v1 (JAR) and v2 (APK Signature Scheme) signing so BlueStacks and older Android installers accept the APK.
    // Capacitor 8 uses AGP 8+, where enableV1Signing/enableV2Signing are the supported SigningConfig properties.
    if (!gradle.includes('enableV1Signing')) {
      if (/signingConfigs\s*\{/.test(gradle)) {
        gradle = gradle.replace(
          /signingConfigs\s*\{/,
          'signingConfigs {\n        debug {\n            enableV1Signing true\n            enableV2Signing true\n        }',
        );
      } else if (/\n\s*buildTypes\s*\{/.test(gradle)) {
        const signingBlock = [
          '    signingConfigs {',
          '        debug {',
          '            enableV1Signing true',
          '            enableV2Signing true',
          '        }',
          '    }',
          '',
          '    buildTypes {',
        ].join('\n');
        gradle = gradle.replace(/\n\s*buildTypes\s*\{/, `\n${signingBlock}`);
      }
    }
    fs.writeFileSync(buildGradlePath, gradle, 'utf8');
    console.log(`[OK] Patched android/app/build.gradle (v${rawVersion} / code ${versionCode}, v1+v2 signing enabled)`);
  }

  console.log('[OK] Patched Android project with TuneTrailDownloadsPlugin + storage permissions');
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function setPlistKey(xml, key, type, value) {
  const valueXml = type === 'bool' ? (value ? '<true/>' : '<false/>') : `<string>${escapeXml(value)}</string>`;
  const keyPattern = new RegExp(`(<key>${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</key>\\s*)(<[^>]+/>|<string>[\\s\\S]*?</string>)`);
  if (keyPattern.test(xml)) {
    return xml.replace(keyPattern, `$1${valueXml}`);
  }
  const closeIndex = xml.lastIndexOf('</dict>');
  if (closeIndex < 0) throw new Error(`Info.plist is missing closing </dict> while setting ${key}`);
  return `${xml.slice(0, closeIndex)}\t<key>${key}</key>\n\t${valueXml}\n${xml.slice(closeIndex)}`;
}

function patchIos() {
  const plistPath = path.join(root, 'ios', 'App', 'App', 'Info.plist');
  if (!fs.existsSync(plistPath)) {
    console.error('[ERROR] ios/App/App/Info.plist not found. Run "npx cap add ios" first.');
    process.exit(1);
  }
  let xml = fs.readFileSync(plistPath, 'utf8');
  // App appears in the Files app as "On My iPad/iPhone -> TuneTrail" with MP3s written to Documents.
  xml = setPlistKey(xml, 'CFBundleDisplayName', 'string', 'TuneTrail');
  xml = setPlistKey(xml, 'UIFileSharingEnabled', 'bool', true);
  xml = setPlistKey(xml, 'LSSupportsOpeningDocumentsInPlace', 'bool', true);
  // Fullscreen with no status bar/clock overlaying the app.
  xml = setPlistKey(xml, 'UIViewControllerBasedStatusBarAppearance', 'bool', false);
  xml = setPlistKey(xml, 'UIStatusBarHidden', 'bool', true);
  xml = setPlistKey(xml, 'UIRequiresFullScreen', 'bool', true);
  fs.writeFileSync(plistPath, xml, 'utf8');
  console.log('[OK] Patched iOS Info.plist (TuneTrail Files folder, file sharing, fullscreen/status bar hidden)');
}

if (target === 'android') patchAndroid();
else if (target === 'ios') patchIos();
else {
  console.error('Usage: node scripts/patch-native.mjs <android|ios>');
  process.exit(1);
}
