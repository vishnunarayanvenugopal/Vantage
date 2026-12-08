import Foundation
import Capacitor
import Security
import LocalAuthentication

@objc(VantageAuthPlugin)
public class VantageAuthPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VantageAuthPlugin"
    public let jsName = "VantageAuth"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearToken", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "verifyBiometric", returnType: CAPPluginReturnPromise)
    ]

    private let service = "app.vantage.personal.auth"
    private let account = "bearer_token"
    #if targetEnvironment(simulator)
    private let simFallbackKey = "vantage.simulator.bearer_token"
    #endif

    @objc func getToken(_ call: CAPPluginCall) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, let token = String(data: data, encoding: .utf8) {
            call.resolve(["token": token])
            return
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement, let simToken = UserDefaults.standard.string(forKey: simFallbackKey) {
            call.resolve(["token": simToken])
            return
        }
        #endif
        call.resolve(["token": NSNull()])
    }

    @objc func setToken(_ call: CAPPluginCall) {
        guard let token = call.getString("token"), !token.isEmpty else {
            call.reject("Token is required")
            return
        }
        guard let data = token.data(using: .utf8) else {
            call.reject("Invalid token encoding")
            return
        }
        let deleteQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(deleteQuery as CFDictionary)

        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        if status == errSecSuccess {
            call.resolve(["stored": true])
            return
        }
        #if targetEnvironment(simulator)
        if status == errSecMissingEntitlement {
            UserDefaults.standard.set(token, forKey: simFallbackKey)
            call.resolve(["stored": true, "simulatorFallback": true])
            return
        }
        #endif
        call.reject("Failed to store token in Keychain (\(status))")
    }

    @objc func clearToken(_ call: CAPPluginCall) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
        #if targetEnvironment(simulator)
        UserDefaults.standard.removeObject(forKey: simFallbackKey)
        #endif
        call.resolve(["cleared": true])
    }

    @objc func verifyBiometric(_ call: CAPPluginCall) {
        let reason = call.getString("reason") ?? "Unlock Vantage"
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            call.resolve(["verified": false, "error": error?.localizedDescription ?? "Biometrics unavailable"])
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, authError in
            DispatchQueue.main.async {
                call.resolve([
                    "verified": success,
                    "error": authError?.localizedDescription ?? NSNull()
                ])
            }
        }
    }
}
