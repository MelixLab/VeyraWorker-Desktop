package app.meow.viewer;

import android.content.*;
import android.security.keystore.*;
import android.util.Base64;
import java.security.KeyStore;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/** Deliberately no refresh token: request fresh browser authorization at expiry. */
final class AccountSession {
    private static final String ALIAS="work.lingxi.account.v1";
    private final SharedPreferences prefs;
    String token; long expires;
    AccountSession(Context c){prefs=c.getSharedPreferences("lingxi_account",0);try{
        if(!prefs.contains("ct"))return;Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,key(false),new GCMParameterSpec(128,decode("iv")));JSONObject s=new JSONObject(new String(cipher.doFinal(decode("ct")),"UTF-8"));
        if(!s.getString("issuer").equals(Lingxi.SITE)||!s.getString("client").equals(Lingxi.CLIENT))throw new Exception();token=s.getString("token");expires=s.getLong("expires");if(!valid())clear();
    }catch(Exception e){clear();}}
    private byte[] decode(String k){return Base64.decode(prefs.getString(k,""),Base64.NO_WRAP);}
    private static java.security.Key key(boolean create)throws Exception{KeyStore ks=KeyStore.getInstance("AndroidKeyStore");ks.load(null);if(ks.containsAlias(ALIAS))return ks.getKey(ALIAS,null);if(!create)throw new Exception();KeyGenerator gen=KeyGenerator.getInstance("AES","AndroidKeyStore");gen.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes("GCM").setEncryptionPaddings("NoPadding").build());return gen.generateKey();}
    boolean valid(){return token!=null&&System.currentTimeMillis()<expires;}
    void save(JSONObject r)throws Exception{String t=r.getString("access_token");if(!t.matches("[!-~]+"))throw new Exception();long exp=System.currentTimeMillis()+Math.min(31536000L,Math.max(0,r.optLong("expires_in",3600)))*1000L;
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,key(true));byte[] data=new JSONObject().put("issuer",Lingxi.SITE).put("client",Lingxi.CLIENT).put("token",t).put("expires",exp).toString().getBytes("UTF-8");if(!prefs.edit().putString("ct",Base64.encodeToString(cipher.doFinal(data),2)).putString("iv",Base64.encodeToString(cipher.getIV(),2)).commit())throw new Exception();token=t;expires=exp;}
    void clear(){token=null;expires=0;prefs.edit().clear().commit();try{KeyStore ks=KeyStore.getInstance("AndroidKeyStore");ks.load(null);ks.deleteEntry(ALIAS);}catch(Exception ignored){}}
}
