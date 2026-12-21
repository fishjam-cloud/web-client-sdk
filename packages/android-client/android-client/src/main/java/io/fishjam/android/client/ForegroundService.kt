package io.fishjam.android.client

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Resources
import android.os.Build
import android.os.IBinder
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/** How loudly the notification of the foreground service announces itself. */
enum class ForegroundServiceImportance {
    Low,
    High
}

/**
 * What the foreground service keeps alive and what its notification shows.
 *
 * @property enableCamera Keep the camera running in the background. Needs the `CAMERA` permission.
 * @property enableMicrophone Keep the microphone running in the background. Needs the `RECORD_AUDIO` permission.
 * @property enableScreenSharing Allow the media projection type once screen sharing starts. Android 14
 * and later need the user's screen capture consent before that type takes effect.
 * @property channelId Id of the notification channel. Must be unique per app.
 * @property channelName Name of the notification channel, shown to the user in the system settings.
 * @property notificationTitle First row of the notification.
 * @property notificationContent Second row of the notification.
 * @property statusBarIcon Drawable resource for the icon in the status bar. `0` uses the system info icon.
 * Android paints this icon as a white silhouette, so pass a single-color image.
 * The circle next to the app name is the app's launcher icon, which Android draws itself.
 * @property importance [ForegroundServiceImportance.High] or [ForegroundServiceImportance.Low].
 * @property onlyAlertOnce Alert (sound, vibration) only the first time the notification shows.
 * @property contentIntent What a tap on the notification opens. `null` opens the app's launcher
 * activity without closing activities above it.
 */
data class ForegroundServiceConfig(
    val enableCamera: Boolean = false,
    val enableMicrophone: Boolean = false,
    val enableScreenSharing: Boolean = false,
    val channelId: String = DEFAULT_CHANNEL_ID,
    val channelName: String = DEFAULT_CHANNEL_NAME,
    val notificationTitle: String = DEFAULT_TITLE,
    val notificationContent: String = DEFAULT_CONTENT,
    val statusBarIcon: Int = 0,
    val importance: ForegroundServiceImportance = ForegroundServiceImportance.High,
    val onlyAlertOnce: Boolean = false,
    val contentIntent: PendingIntent? = null
) {
    companion object {
        const val DEFAULT_CHANNEL_ID = "com.fishjam.foregroundservice.channel"
        const val DEFAULT_CHANNEL_NAME = "Fishjam Notifications"
        const val DEFAULT_TITLE = "Your call is ongoing"
        const val DEFAULT_CONTENT = "Tap to return to the call."
    }
}

/**
 * Keeps a call running while the app is in the background, using an Android foreground service.
 * Call [start] when you join a room and [stop] when you leave it.
 *
 * The app declares the service and its permissions in its own `AndroidManifest.xml`:
 *
 * ```xml
 * <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
 * <uses-permission android:name="android.permission.FOREGROUND_SERVICE_CAMERA" />
 * <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MICROPHONE" />
 * <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION" />
 * <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
 *
 * <service
 *     android:name="io.fishjam.android.client.FishjamForegroundService"
 *     android:exported="false"
 *     android:foregroundServiceType="camera|microphone|mediaProjection" />
 * ```
 */
object ForegroundService {
    private const val TAG = "FishjamForegroundService"
    private const val FOREGROUNDED_TIMEOUT_MS = 3_000L

    private val lastConfig = AtomicReference<ForegroundServiceConfig?>(null)

    @Volatile
    private var screenShareActive = false

    private val foregrounded = AtomicReference<CompletableDeferred<Unit>?>(null)

    /**
     * Starts the service, or replaces the config of the running one.
     * The service type is the union of camera, microphone and media projection that [config] enables
     * and that the app is allowed to use. With no type left, the service stops.
     *
     * On Android 13 and later this first asks for the notification permission when it was not asked yet.
     * When the user refuses, the service still starts: the notification is hidden, the app keeps running.
     */
    suspend fun start(context: Context, config: ForegroundServiceConfig = ForegroundServiceConfig()) {
        val appContext = context.applicationContext
        requestNotificationPermission(appContext)
        lastConfig.set(config)
        apply(appContext, config, screenShareActive)
    }

    /** Stops the service and removes its notification. */
    fun stop(context: Context) {
        val appContext = context.applicationContext
        lastConfig.set(null)
        screenShareActive = false
        completeForegrounded()
        appContext.stopService(Intent(appContext, FishjamForegroundService::class.java))
    }

    /** True when the last [start] config allows screen sharing. */
    fun isScreenSharingEnabled(): Boolean = lastConfig.get()?.enableScreenSharing == true

    /**
     * Turns the media projection type on after the user consents to screen capture, then waits
     * until the service has called `startForeground`. MediaProjection needs that type to be active
     * before capture starts, or the frames stay black.
     */
    internal suspend fun activateScreenShare(context: Context) {
        val appContext = context.applicationContext
        val config =
            lastConfig.get()
                ?: throw IllegalStateException(
                    "Start ForegroundService with enableScreenSharing before screen sharing"
                )
        if (!config.enableScreenSharing) {
            throw IllegalStateException(
                "ForegroundServiceConfig.enableScreenSharing must be true before screen sharing"
            )
        }
        val waiter = CompletableDeferred<Unit>()
        foregrounded.set(waiter)
        screenShareActive = true
        apply(appContext, config, screenShareActive = true)
        withTimeoutOrNull(FOREGROUNDED_TIMEOUT_MS) { waiter.await() }
            ?: FishjamLog.w(TAG, "Timed out waiting for the service to foreground with mediaProjection")
        if (foregrounded.compareAndSet(waiter, null)) {
            // Timed out or the service never signaled; clear the waiter.
        }
    }

    /** Drops the media projection type after screen sharing stops. */
    internal fun deactivateScreenShare(context: Context) {
        val appContext = context.applicationContext
        screenShareActive = false
        completeForegrounded()
        val config = lastConfig.get() ?: return
        apply(appContext, config, screenShareActive = false)
    }

    internal fun onServiceForegrounded() {
        completeForegrounded()
    }

    private fun completeForegrounded() {
        foregrounded.getAndSet(null)?.complete(Unit)
    }

    private suspend fun requestNotificationPermission(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val permission = Manifest.permission.POST_NOTIFICATIONS
        if (OsPermissions.query(context, permission) != PermissionStatus.Prompt) return
        val status = OsPermissions.request(context, permission)
        if (status != PermissionStatus.Granted) {
            FishjamLog.w(TAG, "Notification permission was not granted, the notification will be hidden")
        }
    }

    private fun apply(context: Context, config: ForegroundServiceConfig, screenShareActive: Boolean) {
        val types =
            foregroundServiceTypes(
                config = config,
                sdkInt = Build.VERSION.SDK_INT,
                cameraGranted = isGranted(context, Manifest.permission.CAMERA),
                microphoneGranted = isGranted(context, Manifest.permission.RECORD_AUDIO),
                screenShareActive = screenShareActive
            )
        val intent = Intent(context, FishjamForegroundService::class.java)
        if (types.isEmpty()) {
            context.stopService(intent)
            completeForegrounded()
            return
        }
        intent
            .putExtra(FishjamForegroundService.EXTRA_CHANNEL_ID, config.channelId)
            .putExtra(FishjamForegroundService.EXTRA_CHANNEL_NAME, config.channelName)
            .putExtra(FishjamForegroundService.EXTRA_TITLE, config.notificationTitle)
            .putExtra(FishjamForegroundService.EXTRA_CONTENT, config.notificationContent)
            .putExtra(FishjamForegroundService.EXTRA_STATUS_BAR_ICON, config.statusBarIcon)
            .putExtra(FishjamForegroundService.EXTRA_IMPORTANCE, config.importance.name)
            .putExtra(FishjamForegroundService.EXTRA_ONLY_ALERT_ONCE, config.onlyAlertOnce)
            .putExtra(FishjamForegroundService.EXTRA_TYPES, types.toIntArray())
        config.contentIntent?.let { intent.putExtra(FishjamForegroundService.EXTRA_CONTENT_INTENT, it) }
        try {
            val component =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            if (component == null) {
                FishjamLog.e(TAG, "${FishjamForegroundService::class.java.name} is not declared in AndroidManifest.xml")
                completeForegrounded()
            }
        } catch (error: RuntimeException) {
            FishjamLog.e(TAG, "Failed to start the foreground service", error)
            completeForegrounded()
        }
    }

    private fun isGranted(context: Context, permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
}

/**
 * The foreground service types for [config]. Empty when the service has nothing to keep alive.
 * Before Android 10 service types do not exist, so one `0` entry stands for "start the service".
 *
 * The media projection type is added only when [config] allows screen sharing and [screenShareActive]
 * is true. Android 14 refuses that type before the user consents to screen capture.
 */
internal fun foregroundServiceTypes(
    config: ForegroundServiceConfig,
    sdkInt: Int,
    cameraGranted: Boolean,
    microphoneGranted: Boolean,
    screenShareActive: Boolean = false
): List<Int> {
    if (sdkInt < Build.VERSION_CODES.Q) {
        val anyEnabled =
            config.enableCamera ||
                config.enableMicrophone ||
                (config.enableScreenSharing && screenShareActive)
        return if (anyEnabled) listOf(0) else emptyList()
    }
    return buildList {
        if (config.enableCamera && cameraGranted) add(ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
        if (config.enableMicrophone && microphoneGranted) add(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        if (config.enableScreenSharing && screenShareActive) {
            add(ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        }
    }
}

/**
 * Foreground service that keeps the app process, and so the call, running while the app is in the
 * background. Start it with [ForegroundService.start]. The app declares it in its `AndroidManifest.xml`.
 */
class FishjamForegroundService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent != null) startInForeground(intent)
        return START_NOT_STICKY
    }

    private fun startInForeground(intent: Intent) {
        val channelId = intent.getStringExtra(EXTRA_CHANNEL_ID) ?: return
        val channelName = intent.getStringExtra(EXTRA_CHANNEL_NAME) ?: return
        val highImportance = intent.getStringExtra(EXTRA_IMPORTANCE) != ForegroundServiceImportance.Low.name
        val types = intent.getIntArrayExtra(EXTRA_TYPES)?.fold(0) { acc, type -> acc or type } ?: 0

        createChannel(channelId, channelName, highImportance)
        val notification =
            buildNotification(
                channelId = channelId,
                title = intent.getStringExtra(EXTRA_TITLE),
                content = intent.getStringExtra(EXTRA_CONTENT),
                statusBarIcon = intent.getIntExtra(EXTRA_STATUS_BAR_ICON, 0),
                highImportance = highImportance,
                onlyAlertOnce = intent.getBooleanExtra(EXTRA_ONLY_ALERT_ONCE, false),
                contentIntent = contentIntentExtra(intent)
            )

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification)
            ForegroundService.onServiceForegrounded()
            return
        }
        try {
            startForeground(NOTIFICATION_ID, notification, types)
            ForegroundService.onServiceForegrounded()
        } catch (error: SecurityException) {
            // Android 14 and later refuse mediaProjection before the user consents to screen capture,
            // and refuse camera or microphone when the app is already in the background.
            // A service that never reaches the foreground crashes the app, so retry without projection.
            val withoutProjection = types and ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION.inv()
            FishjamLog.w(TAG, "Could not start with types $types, retrying with $withoutProjection", error)
            try {
                startForeground(NOTIFICATION_ID, notification, withoutProjection)
                ForegroundService.onServiceForegrounded()
            } catch (retryError: Exception) {
                FishjamLog.e(TAG, "Could not start the foreground service, stopping it", retryError)
                stopSelf()
            }
        }
    }

    private fun buildNotification(
        channelId: String,
        title: String?,
        content: String?,
        statusBarIcon: Int,
        highImportance: Boolean,
        onlyAlertOnce: Boolean,
        contentIntent: PendingIntent?
    ): Notification {
        val resolvedIntent =
            contentIntent
                ?: packageManager.getLaunchIntentForPackage(packageName)?.let { launchIntent ->
                    PendingIntent.getActivity(
                        this,
                        0,
                        launchIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                    )
                }
        val builder =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(this, channelId)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(this).setPriority(
                    if (highImportance) Notification.PRIORITY_HIGH else Notification.PRIORITY_LOW
                )
            }
        builder
            .setContentTitle(title)
            .setContentText(content)
            .setContentIntent(resolvedIntent)
            .setOnlyAlertOnce(onlyAlertOnce)
            .setOngoing(true)
        val statusBarIconId = statusBarIcon.takeIf { it != 0 } ?: android.R.drawable.ic_dialog_info
        try {
            builder.setSmallIcon(statusBarIconId)
        } catch (error: Resources.NotFoundException) {
            FishjamLog.w(TAG, "Status bar icon $statusBarIconId was not found, using the system icon", error)
            builder.setSmallIcon(android.R.drawable.ic_dialog_info)
        }
        return builder.build()
    }

    private fun createChannel(channelId: String, channelName: String, highImportance: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val level = if (highImportance) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_LOW
        getSystemService(NotificationManager::class.java)
            ?.createNotificationChannel(NotificationChannel(channelId, channelName, level))
    }

    internal companion object {
        private const val TAG = "FishjamForegroundService"
        private const val NOTIFICATION_ID = 0x46_4A_46_53

        const val EXTRA_CHANNEL_ID = "channelId"
        const val EXTRA_CHANNEL_NAME = "channelName"
        const val EXTRA_TITLE = "notificationTitle"
        const val EXTRA_CONTENT = "notificationContent"
        const val EXTRA_STATUS_BAR_ICON = "statusBarIcon"
        const val EXTRA_IMPORTANCE = "importance"
        const val EXTRA_ONLY_ALERT_ONCE = "onlyAlertOnce"
        const val EXTRA_TYPES = "foregroundServiceTypes"
        const val EXTRA_CONTENT_INTENT = "contentIntent"

        private fun contentIntentExtra(intent: Intent): PendingIntent? =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(EXTRA_CONTENT_INTENT, PendingIntent::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(EXTRA_CONTENT_INTENT)
            }
    }
}

/** What [FishjamClient.foregroundServiceConfig] does. Reconnects do not start the service again. */
internal enum class ForegroundServiceOwnerStep {
    Start,
    Stop,
    None
}

internal fun foregroundServiceOwnerStep(
    config: ForegroundServiceConfig?,
    startedByClient: Boolean,
    joining: Boolean = false,
    status: PeerStatus? = null,
    streamActive: Boolean = false
): ForegroundServiceOwnerStep {
    if (config == null) return ForegroundServiceOwnerStep.None
    if (joining || streamActive) {
        return if (startedByClient) ForegroundServiceOwnerStep.None else ForegroundServiceOwnerStep.Start
    }
    val ended = status == PeerStatus.Idle || status is PeerStatus.Error
    if (ended && startedByClient) return ForegroundServiceOwnerStep.Stop
    return ForegroundServiceOwnerStep.None
}
