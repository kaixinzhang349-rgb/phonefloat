package com.phonefloat.remote

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/**
 * 空实现 NotificationListenerService（AP-5c M1 授权入口）：
 *
 * 唯一作用：让用户可以在 Android 系统设置「通知使用权」中授权本应用，从而使
 * MediaSessionManager.getActiveSessions(componentName) 能合法枚举当前活跃媒体会话。
 *
 * 隐私硬约束（代码级承诺并有静态检查守护）：
 *  - 两个通知回调均为空实现，绝不读取回调参数（不访问标题、正文、包名、图标、Action 或 extras）；
 *  - 不缓存、不持久化、不通过任何网络通道发送任何通知数据；
 *  - 本服务不与无障碍服务混用，也不监听蓝牙耳机按键。
 */
class MediaSessionListenerService : NotificationListenerService() {

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        // 刻意空实现：不读取任何通知内容
    }

    override fun onNotificationRemoved(sbn: StatusBarNotification?) {
        // 刻意空实现：不读取任何通知内容
    }
}
