package com.phonefloat.remote

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Build
import android.util.DisplayMetrics
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent

/**
 * 只负责执行系统级手势：滑动（上/下）、点击、返回、主页。
 * 不读取窗口内容（canRetrieveWindowContent=false），权限最小化。
 */
class ControlAccessibilityService : AccessibilityService() {

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit

    override fun onInterrupt() = Unit

    private fun screenSize(): Pair<Int, Int> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bounds = getSystemService(WindowManager::class.java).currentWindowMetrics.bounds
            bounds.width() to bounds.height()
        } else {
            val dm = DisplayMetrics()
            @Suppress("DEPRECATION")
            getSystemService(WindowManager::class.java).defaultDisplay.getRealMetrics(dm)
            dm.widthPixels to dm.heightPixels
        }
    }

    private fun line(x1: Float, y1: Float, x2: Float, y2: Float): Path = Path().apply {
        moveTo(x1, y1)
        lineTo(x2, y2)
    }

    private fun dispatch(gesture: GestureDescription, done: (Boolean) -> Unit) {
        val accepted = dispatchGesture(gesture, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) = done(true)
            override fun onCancelled(gestureDescription: GestureDescription?) = done(false)
        }, null)
        if (!accepted) done(false)
    }

    /** 当前前台界面的一次手指上滑 / 下滑（翻下一条 / 上一条） */
    fun swipe(up: Boolean, done: (Boolean) -> Unit) {
        val (w, h) = screenSize()
        val x = w * 0.5f
        val y1 = h * (if (up) 0.72f else 0.30f)
        val y2 = h * (if (up) 0.30f else 0.72f)
        val stroke = GestureDescription.StrokeDescription(line(x, y1, x, y2), 0L, 260L)
        dispatch(GestureDescription.Builder().addStroke(stroke).build(), done)
    }

    /** 按相对坐标点击（默认 0.5, 0.45 落在抖音视频安全区，不会点到右侧按钮/底部文案） */
    fun tap(xf: Float, yf: Float, done: (Boolean) -> Unit) {
        val (w, h) = screenSize()
        val x = w * xf.coerceIn(0f, 1f)
        val y = h * yf.coerceIn(0f, 1f)
        // 1px 级小位移在触摸阈值内，等价于点击，兼容部分 ROM
        val stroke = GestureDescription.StrokeDescription(line(x, y, x + 1f, y + 1f), 0L, 60L)
        dispatch(GestureDescription.Builder().addStroke(stroke).build(), done)
    }

    fun back(done: (Boolean) -> Unit) {
        done(performGlobalAction(GLOBAL_ACTION_BACK))
    }

    fun home(done: (Boolean) -> Unit) {
        done(performGlobalAction(GLOBAL_ACTION_HOME))
    }

    companion object {
        @Volatile
        var instance: ControlAccessibilityService? = null
    }
}
