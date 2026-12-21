package io.fishjam.example

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.material3.MaterialTheme
import io.fishjam.android.client.voip.VoIP

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        VoIP.attach(applicationContext)
        setContent {
            MaterialTheme {
                VoIPCallScreen()
            }
        }
    }
}
