import UIKit
import Capacitor

class VantageViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(VantageAuthPlugin())
        bridge?.registerPluginInstance(VantageSpeechPlugin())
        bridge?.registerPluginInstance(VantageHealthSyncPlugin())
    }
}
