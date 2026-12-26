package space.vortexmc.yardshift.android

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class InstallApkArgs {
    lateinit var path: String
}

@TauriPlugin
class YardShiftAndroidPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun installApk(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(InstallApkArgs::class.java)
            val file = File(args.path).canonicalFile
            val cacheRoot = activity.cacheDir.canonicalPath + File.separator
            if (!file.path.startsWith(cacheRoot) || !file.isFile) {
                invoke.reject("APK must be a file inside the app cache.")
                return
            }

            if (!activity.packageManager.canRequestPackageInstalls()) {
                val settings = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(settings)
                invoke.resolve(JSObject().put("started", false))
                return
            }

            val uri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.yardshift.fileprovider",
                file
            )
            val install = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(install)
            invoke.resolve(JSObject().put("started", true))
        } catch (e: Exception) {
            invoke.reject(e.message ?: "Failed to start APK installer.")
        }
    }
}
