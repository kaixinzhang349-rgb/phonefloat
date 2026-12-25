package com.phonefloat.remote

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.view.Gravity
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import com.google.zxing.BinaryBitmap
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 扫电脑控制台上的配对二维码：phonefloat://pair?server=...&code=...
 * 识别成功把 payload 通过 setResult 的 "payload" extra 返回给 MainActivity。
 */
class ScanActivity : Activity() {
    private var surfaceView: SurfaceView? = null
    private var reader: ImageReader? = null
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private val done = AtomicBoolean(false)
    private val decoder = MultiFormatReader()
    private var started = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val root = FrameLayout(this)
        val sv = SurfaceView(this)
        surfaceView = sv
        root.addView(sv, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val tip = TextView(this).apply {
            text = "对准电脑上的配对二维码（约 2 秒）"
            setTextColor(Color.WHITE)
            textSize = 16f
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#99000000"))
            setPadding(16, 40, 16, 40)
        }
        root.addView(tip, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        setContentView(root)

        val ht = HandlerThread("pf-scan")
        ht.start()
        thread = ht
        handler = Handler(ht.looper)

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), 91)
        } else {
            startPreview()
        }
        Handler(Looper.getMainLooper()).postDelayed({ finishWith(null) }, 25000)
    }

    private fun startPreview() {
        if (started) return
        started = true
        surfaceView?.holder?.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) { openCamera(holder.surface) }
            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {}
            override fun surfaceDestroyed(holder: SurfaceHolder) { closeAll() }
        })
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 91) {
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) startPreview()
            else finishWith(null)
        }
    }

    private fun openCamera(previewSurface: Surface) {
        try {
            val cm = getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val id = cm.cameraIdList.firstOrNull { cid ->
                cm.getCameraCharacteristics(cid).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: cm.cameraIdList.firstOrNull() ?: return
            val ch = cm.getCameraCharacteristics(id)
            val map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return
            val sizes = map.getOutputSizes(ImageFormat.YUV_420_888) ?: return
            val target = sizes.filter { it.width <= 1280 && it.height <= 1280 }.maxByOrNull { it.width * it.height }
                ?: sizes.maxByOrNull { it.width * it.height } ?: return

            val ir = ImageReader.newInstance(target.width, target.height, ImageFormat.YUV_420_888, 2)
            reader = ir
            ir.setOnImageAvailableListener(ImageReader.OnImageAvailableListener { r -> onFrame(r) }, handler)

            @Suppress("DEPRECATION")
            cm.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(cam: CameraDevice) {
                    device = cam
                    try {
                        @Suppress("DEPRECATION")
                        cam.createCaptureSession(listOf(previewSurface, ir.surface), object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(s: CameraCaptureSession) {
                                if (done.get()) return
                                session = s
                                try {
                                    val req = cam.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
                                    req.addTarget(previewSurface)
                                    req.addTarget(ir.surface)
                                    req.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                                    s.setRepeatingRequest(req.build(), null, handler)
                                } catch (e: Exception) { /* ignore */ }
                            }
                            override fun onConfigureFailed(s: CameraCaptureSession) {}
                        }, handler)
                    } catch (e: Exception) { /* ignore */ }
                }
                override fun onDisconnected(cam: CameraDevice) { cam.close() }
                override fun onError(cam: CameraDevice, error: Int) { cam.close() }
            }, handler)
        } catch (e: Exception) {
            finishWith(null)
        }
    }

    private fun onFrame(r: ImageReader) {
        if (done.get()) return
        val img = try { r.acquireNextImage() } catch (e: Exception) { null } ?: return
        try {
            val w = img.width
            val h = img.height
            val plane = img.planes[0]
            val rowStride = plane.rowStride
            val buf = plane.buffer
            val data = ByteArray(w * h)
            if (rowStride == w) {
                buf.rewind()
                buf.get(data, 0, minOf(data.size, buf.remaining()))
            } else {
                val row = ByteArray(rowStride)
                var off = 0
                for (y in 0 until h) {
                    buf.position(y * rowStride)
                    val n = minOf(rowStride, buf.remaining())
                    buf.get(row, 0, n)
                    System.arraycopy(row, 0, data, off, w)
                    off += w
                }
            }
            val source = PlanarYUVLuminanceSource(data, w, h, 0, 0, w, h, false)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            try {
                val result = decoder.decodeWithState(bitmap)
                val text = result?.text
                if (text != null && text.startsWith("phonefloat://pair")) {
                    finishWith(text)
                }
            } catch (e: Exception) { /* NotFound: keep scanning */ }
        } catch (e: Exception) {
        } finally {
            try { img.close() } catch (e: Exception) {}
        }
    }

    private fun finishWith(payload: String?) {
        if (!done.compareAndSet(false, true)) return
        runOnUiThread {
            try {
                if (payload != null) setResult(RESULT_OK, Intent().putExtra("payload", payload))
                else setResult(RESULT_CANCELED)
            } catch (e: Exception) {}
            finish()
        }
    }

    private fun closeAll() {
        try { session?.close() } catch (e: Exception) {}
        try { device?.close() } catch (e: Exception) {}
        try { reader?.close() } catch (e: Exception) {}
        session = null
        device = null
        reader = null
    }

    override fun onDestroy() {
        closeAll()
        try { thread?.quitSafely() } catch (e: Exception) {}
        super.onDestroy()
    }
}
